/**
 * dsh-auto-archive-echo — idle-based automatic session archiving for DeepSeek
 * Harness.
 *
 * DeepSeek Harness ships manual session archiving only. This plugin periodically
 * scans stored sessions, measures how long each one has been untouched, and
 * archives the idle ones through the official `ctx.workspaceRegistry` API. It
 * never deletes a session, never kills a running turn, and never touches a
 * pinned or delegated child session unless you tell it to.
 *
 * The module is a plain cordis functional plugin (`name` + `apply`) with no
 * runtime dependency on cordis or any `@deepseek-ai/*` package, so it shares the
 * host process's own runtime instances instead of loading a second copy.
 *
 * @module dsh-auto-archive-echo
 */

import fsp from 'node:fs/promises'

import z from '@deepseek-ai/schemastery'

import { resolveConfig } from './config.js'
import { describeSkips, selectCandidates } from './scan.js'
import { loadState, pruneCooldowns, saveState } from './state.js'

/** cordis plugin name. */
export const name = 'auto-archive-echo'

/**
 * Configuration schema.
 *
 * Every field is declared `.volatile()`, which is what makes DeepSeek Harness
 * render the plugin in its native settings page and write edits straight back
 * to the profile patch. Without that marker the fields stay file-only: the
 * settings surface shows nothing for a plugin it cannot edit live.
 *
 * Bounds here mirror `config.js`; the schema fails first at the host boundary,
 * the hand-written validator still guards direct callers and tests.
 */
export const Config = z.object({
  enabled: z.boolean().default(true)
    .comment('启用定时扫描 / Enable')
    .description('Run the periodic scan. / 是否启用定时扫描。').volatile(),
  idleHours: z.number().min(0.01).max(8760).default(72)
    .comment('闲置阈值（小时） / Idle hours')
    .description('Archive a session after this many hours untouched. / 闲置多少小时后归档。').volatile(),
  checkIntervalMinutes: z.number().min(1).max(1440).default(30)
    .comment('扫描周期（分钟） / Check interval')
    .description('Minutes between scans. / 扫描周期（分钟）。').volatile(),
  startupDelaySeconds: z.number().min(0).max(86400).default(90)
    .comment('启动延迟（秒） / Startup delay')
    .description('Seconds to wait before the first scan after boot. / 启动后首次扫描前的等待秒数。').volatile(),
  minSessionAgeHours: z.number().min(0).max(8760).default(24)
    .comment('新会话保护（小时） / Keep newer than')
    .description('Never archive a session younger than this. / 新会话保护期（小时）。').volatile(),
  rearchiveCooldownHours: z.number().min(0).max(8760).default(48)
    .comment('重复归档冷却（小时） / Cooldown')
    .description('Wait this long before archiving the same session again. / 同一会话重新归档的冷却期（小时）。').volatile(),
  skipPinned: z.boolean().default(true)
    .comment('跳过置顶会话 / Skip pinned')
    .description('Never archive a pinned session. / 跳过置顶会话。').volatile(),
  skipSubagentSessions: z.boolean().default(true)
    .comment('跳过子代理会话 / Skip subagents')
    .description('Never archive a delegated subagent session. / 跳过子代理会话。').volatile(),
  dryRun: z.boolean().default(false)
    .comment('仅预览 / Dry run')
    .description('Log what would be archived without archiving. / 只预览、不实际归档。').volatile(),
  maxArchivesPerRun: z.number().step(1).min(0).max(100000).default(100)
    .comment('单轮上限 / Max per run')
    .description('Upper bound per scan; 0 means no bound. / 每轮最多归档数，0 表示不限制。').volatile(),
  excludeCwds: z.array(z.string()).default([])
    .comment('排除的工作目录 / Excluded working dirs')
    .description('Skip sessions whose working directory starts with any of these prefixes. / 排除的工作目录前缀。').volatile(),
  logEachArchive: z.boolean().default(false)
    .comment('逐条记录归档 / Log each archive')
    .description('Log one line per archived session. / 每个归档会话单独记一行日志。').volatile(),
})

/** How many session files to `stat` at once during a scan. */
const STAT_CONCURRENCY = 32

/** Abort a whole storage listing that takes longer than this. */
const LIST_TIMEOUT_MS = 120_000

/** Discovery names for the two host services the plugin reads. */
const PERSISTENCE = 'sessionPersistence'
const REGISTRY = 'workspaceRegistry'

/**
 * No declared injections on purpose.
 *
 * cordis reads a plugin's `inject` declaration as a **service name → intercept config** map: an
 * array lists required services, and an object is keyed by service name. It has no
 * `{ required, optional }` shape, so declaring one there injects a service literally named
 * "optional" and every real read still dies with `cannot get property ... without inject`.
 *
 * Declaring the four services as required would instead stop the plugin from mounting at all on a
 * harness that exposes fewer of them. So the plugin declares nothing and reads through
 * `readService()`, which uses `ctx.get()` — cordis's "read without the inject requirement" path —
 * and degrades per feature when a service is missing.
 */
export const inject = []

/**
 * Read a host service without declaring it as an injection.
 *
 * `ctx.get(name)` answers even when the service is not declared in `inject`, and it returns
 * `undefined` instead of throwing while the provider is still booting. The property read is a
 * fallback for a context that predates `get()`.
 *
 * @param {object} ctx - cordis context.
 * @param {string} name - service name, e.g. `sessionPersistence`.
 * @returns {any} the service, or `undefined` when nothing provides it.
 */
export function readService(ctx, name) {
  if (ctx && typeof ctx.get === 'function') {
    try {
      const service = ctx.get(name)
      if (service !== undefined) return service
    } catch {
      // Falls through to the property read: a throwing registry is not fatal here.
    }
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/**
 * Mount the plugin. Registers the manual-trigger routes and schedules the scan loop, then returns;
 * the host keeps the module alive through its plugin tree.
 *
 * @param {object} ctx - cordis context supplied by the host.
 * @param {Record<string, unknown>} [config] - raw configuration from the profile patch.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const logger = createLogger(ctx)
  const source = config

  // Re-resolve on every pass instead of once at mount. Fields declared
  // `.volatile()` are edited live by the settings page, and the accessor cells
  // handed to `apply()` follow those edits without remounting the plugin — so a
  // threshold changed in the UI takes effect on the next scan, not the next
  // restart.
  // `lastSignature` tracks the configuration the log last reflected, so a save
  // from the settings page leaves an auditable line in the host log even though
  // the write itself goes through the harness, not through this plugin.
  let lastSignature = ''

  const readConfig = () => {
    let cfg
    try {
      cfg = resolveConfig(source)
    } catch (error) {
      logger.warn(`config rejected (${describeError(error)}); falling back to defaults`)
      cfg = resolveConfig({})
    }
    const signature = configSignature(cfg)
    if (lastSignature === '') {
      lastSignature = signature
    } else if (signature !== lastSignature) {
      logger.info(`configuration changed: ${lastSignature} -> ${signature}`)
      lastSignature = signature
    }
    return cfg
  }

  // Fail fast at mount: a bad value in the profile patch must be reported when
  // the plugin loads, not swallowed into a silently mis-configured scan.
  const initial = resolveConfig(source)
  lastSignature = configSignature(initial)

  // The manual trigger is registered before the `enabled` gate on purpose: an
  // operator who turns the schedule off still needs a way to run one pass by
  // hand from the settings page.
  const runtime = { lastRun: null, running: false }
  registerManualTrigger(ctx, { readConfig, logger, runtime })

  if (!initial.enabled) {
    logger.info('disabled by config; automatic scans are off (manual trigger still available)')
    return
  }

  let stopped = false
  let timer

  const dispose = () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const schedule = (delayMs) => {
    if (stopped) return
    timer = setTimeout(tick, delayMs)
    // Never keep the process alive just for a maintenance scan.
    timer.unref?.()
  }

  const tick = async () => {
    if (stopped) return
    const cfg = readConfig()
    if (!cfg.enabled) {
      logger.info('disabled by config; scan loop stopped')
      dispose()
      return
    }
    try {
      await runOnce(ctx, cfg, logger, { trigger: 'schedule' })
    } catch (error) {
      logger.warn(`scan failed: ${describeError(error)}`)
    }
    schedule(cfg.intervalMs)
  }

  // Manual trigger from another plugin or a console: `ctx.emit('auto-archive-echo/run')`.
  ctx.on?.('auto-archive-echo/run', () => {
    if (stopped) return
    const cfg = readConfig()
    runOnce(ctx, cfg, logger, { trigger: 'event' })
      .catch(error => logger.warn(`manual scan failed: ${describeError(error)}`))
  })

  // Tie the timer to the plugin's own lifecycle. `ctx.effect` is cordis's
  // disposal hook; `ctx.on('dispose')` is the fallback for a context that does
  // not expose it.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'auto-archive-echo: scan timer')
  } else {
    ctx.on?.('dispose', dispose)
  }

  logger.info(
    `armed: idleHours=${initial.idleHours}, interval=${initial.checkIntervalMinutes}m, `
    + `minAge=${initial.minSessionAgeHours}h, cooldown=${initial.rearchiveCooldownHours}h`
    + `${initial.dryRun ? ', DRY RUN' : ''}`,
  )
  schedule(initial.startupDelayMs)
}

/** Route prefix for the manual trigger API served to the settings page. */
const API_PREFIX = '/auto-archive-echo/api'

/** Refuse request bodies above this; a run request only carries a dryRun flag. */
const MAX_BODY_BYTES = 8 * 1024

/**
 * Serve `POST /auto-archive-echo/api/run` and `GET /auto-archive-echo/api/last`.
 *
 * The settings page owns no host access of its own, so the "scan now" button reaches the host
 * through this fenced HTTP route. Registration is skipped when the harness has no web server, and
 * the button then simply reports that the route is unreachable.
 *
 * @param {object} ctx - host plugin context.
 * @param {{ readConfig: () => object, logger: object, runtime: { lastRun: object|null, running: boolean } }} deps
 * @returns {void}
 */
function registerManualTrigger(ctx, deps) {
  const server = readService(ctx, 'webServer')
  if (!server || typeof server.register !== 'function') {
    // The web server boots after the plugin tree, so retry once it appears instead of giving up:
    // a silently unregistered route is what makes the button fail with an unparseable empty reply.
    if (typeof ctx.inject === 'function') {
      deps.logger.debug('webServer not ready; deferring the manual trigger routes')
      try {
        ctx.inject(['webServer'], (sub) => {
          const late = readService(sub, 'webServer')
          if (late && typeof late.register === 'function') mountRoutes(ctx, late, deps)
          else deps.logger.warn('webServer appeared without a register() method; the "Scan now" button stays disabled')
        })
        return
      } catch (error) {
        deps.logger.warn(`could not defer the manual trigger routes: ${describeError(error)}`)
      }
    }
    deps.logger.warn('webServer not available; the "Scan now" button stays disabled')
    return
  }
  mountRoutes(ctx, server, deps)
}

/**
 * Wire the manual-trigger handler onto an already-available web server.
 *
 * @param {object} ctx - host plugin context.
 * @param {{ register: (spec: object) => unknown }} server - host web server.
 * @param {{ readConfig: () => object, logger: object, runtime: { lastRun: object|null, running: boolean } }} deps
 * @returns {void}
 */
function mountRoutes(ctx, server, deps) {
  // Same admission check the host applies to its own routes: rejects cross-site
  // requests that the browser would otherwise let through with ambient cookies.
  const connection = readService(ctx, 'connection')
  const admit = connection && typeof connection.admit === 'function'
    ? connection.admit.bind(connection)
    : undefined
  const fence = (req) => {
    if (connection && typeof connection.requestRejection === 'function') {
      return connection.requestRejection(req) === undefined
    }
    if (admit) {
      // DSH 0.2.3 removed requestRejection for admit(request), answering
      // `{ peer }` or `{ rejection: status }`. Feed it the same carrier facts the
      // host's own admission path passes, including an absolute URL.
      const host = req.headers?.host ?? 'localhost'
      const scheme = req.socket?.encrypted === true ? 'https' : 'http'
      let url
      try {
        url = new URL(req.url ?? '/', `${scheme}://${host}`).href
      } catch {
        url = `${scheme}://localhost/`
      }
      try {
        const answer = admit({
          method: req.method ?? 'GET',
          headers: req.headers ?? {},
          socket: req.socket,
          url,
        })
        return answer !== undefined && typeof answer?.rejection !== 'number'
      } catch {
        return false
      }
    }
    // A host that exposes the connection service without either gate is a
    // shape this plugin does not understand; stay closed instead of guessing.
    if (connection) return false
    // Fail closed. A harness without the admission service still must not let a foreign page
    // POST here with the user's ambient cookies, so only a same-origin browser call is accepted;
    // a request that carries no such evidence is treated as cross-site.
    const site = req.headers?.['sec-fetch-site']
    if (site === 'same-origin' || site === 'same-site' || site === 'none') return true
    const origin = req.headers?.origin
    const host = req.headers?.host
    if (typeof origin === 'string' && origin !== '' && typeof host === 'string') {
      try {
        return new URL(origin).host === host
      } catch {
        return false
      }
    }
    return false
  }

  const runNow = async (payload) => {
    if (deps.runtime.running) {
      const busy = new Error('a scan is already running')
      busy.status = 409
      throw busy
    }
    deps.runtime.running = true
    try {
      const cfg = deps.readConfig()
      const effective = payload && typeof payload.dryRun === 'boolean'
        ? { ...cfg, dryRun: payload.dryRun }
        : cfg
      deps.logger.info(
        `manual scan requested from the settings page`
        + `${effective.dryRun !== cfg.dryRun ? ` (dry-run forced ${effective.dryRun ? 'on' : 'off'})` : ''}`,
      )
      const result = await runOnce(ctx, effective, deps.logger, { trigger: 'manual' })
      if (result === null) {
        deps.logger.warn('manual scan did not run: host services are not ready yet')
      }
      deps.runtime.lastRun = result === null ? null : { ...result, at: Date.now() }
      return result
    } finally {
      deps.runtime.running = false
    }
  }

  // DSH 0.3 authenticates registered routes itself (the default policy is
  // `required`) and passes the admitted Peer as the handler's third argument.
  // Re-running `connection.admit()` from this plugin's context would resolve
  // the associated `connection.authentication` service under that context,
  // which does not inject it, so Cordis throws and the fence below turns a
  // legitimate request into a 403. Trust the host-admitted peer and keep the
  // old fence only for hosts that invoke handlers without a Peer.
  const handler = async (req, res, peer) => {
    if (peer === undefined && !fence(req)) {
      deps.logger.warn('rejected a cross-site request to the manual trigger')
      writeJson(res, 403, { ok: false, error: 'forbidden' })
      return
    }

    const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
    const method = pathname.startsWith(`${API_PREFIX}/`) ? pathname.slice(API_PREFIX.length + 1) : ''

    if (method === 'run') {
      if (req.method !== 'POST') {
        deps.logger.debug(`manual trigger /run rejected: ${req.method} is not allowed`)
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        const payload = await readJsonBody(req)
        const result = await runNow(payload)
        writeJson(res, 200, { ok: true, result, lastRun: deps.runtime.lastRun })
      } catch (error) {
        const status = error.status ?? 500
        const note = `manual trigger /run failed: ${describeError(error)}`
        // A 409 is the expected answer to a double click, not a defect.
        if (status === 409) deps.logger.info(note)
        else deps.logger.warn(note)
        writeJson(res, status, { ok: false, error: describeError(error) })
      }
      return
    }

    if (method === 'last') {
      writeJson(res, 200, { ok: true, running: deps.runtime.running, lastRun: deps.runtime.lastRun })
      return
    }

    if (method === 'undo') {
      if (req.method !== 'POST') {
        deps.logger.debug(`manual trigger /undo rejected: ${req.method} is not allowed`)
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (deps.runtime.running) {
        // Undoing while a pass is walking the same sessions would race it back into the archive set.
        writeJson(res, 409, { ok: false, error: 'a scan is already running' })
        return
      }
      try {
        const outcome = await undoLastRun(ctx, deps)
        writeJson(res, outcome.ok ? 200 : 503, { ...outcome, lastRun: deps.runtime.lastRun })
      } catch (error) {
        deps.logger.warn(`manual trigger /undo failed: ${describeError(error)}`)
        writeJson(res, 500, { ok: false, error: describeError(error) })
      }
      return
    }

    deps.logger.debug(`manual trigger rejected an unknown method: ${pathname}`)
    writeJson(res, 404, { ok: false, error: 'unknown method' })
  }

  const mount = () => {
    server.register({ kind: 'prefix', path: API_PREFIX, handler })
    deps.logger.debug(`manual trigger routes mounted at ${API_PREFIX}`)
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(mount, 'auto-archive-echo: manual trigger routes')
  } else {
    mount()
  }
}

/**
 * Answer with JSON, never throwing if the socket already went away.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @returns {void}
 */
function writeJson(res, status, payload) {
  try {
    const body = JSON.stringify(payload)
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(body)
  } catch {
    try {
      res.end()
    } catch {
      // socket already closed
    }
  }
}

/**
 * Read a small JSON request body; an empty body resolves to `{}`.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(text)
        resolve(parsed !== null && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('request body must be JSON'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Run one archive pass. Exported for tests and for a manual trigger.
 *
 * @param {object} ctx - cordis context.
 * @param {object} cfg - resolved configuration.
 * @param {{ info: (m: string) => void, warn: (m: string) => void, debug: (m: string) => void }} logger
 * @param {{ trigger?: 'schedule' | 'manual' | 'event' }} [options] - what started this pass;
 *   it is written into the summary line so the log answers "who ran this?".
 * @returns {Promise<null | { scanned: number, archived: number, eligible: number, skipped: object, failed: object, dryRun: boolean }>}
 *   `null` when the host services were not ready yet.
 */
export async function runOnce(ctx, cfg, logger, options = {}) {
  const trigger = options.trigger ?? 'schedule'
  const persistence = readService(ctx, PERSISTENCE)
  const registry = readService(ctx, REGISTRY)

  if (!persistence || typeof persistence.list !== 'function') {
    // A warning rather than debug: a pass that scanned nothing is indistinguishable from a pass
    // that found nothing idle, and this is the only signal that separates them.
    logger.warn(`sessionPersistence not available; skipping this pass`)
    return null
  }
  if (!registry || typeof registry.archiveSession !== 'function') {
    logger.warn(`workspaceRegistry not available; skipping this pass`)
    return null
  }

  let archivedIds
  let pinnedIds
  try {
    archivedIds = new Set(registry.archivedSessionIds ?? [])
    pinnedIds = new Set(registry.pinnedSessionIds ?? [])
  } catch (error) {
    logger.warn(`workspace registry state unavailable: ${describeError(error)}`)
    return null
  }

  const now = Date.now()
  const state = loadState()
  const dropped = pruneCooldowns(state, now, cfg.cooldownMs)
  if (dropped > 0) logger.debug(`dropped ${dropped} expired cooldown entries`)

  const snapshots = await listSnapshots(persistence)
  if (snapshots === null) {
    logger.warn(`storage listing timed out after ${LIST_TIMEOUT_MS}ms; skipping this pass`)
    return null
  }

  const entries = await toEntries(snapshots)
  const { candidates, skipped, eligible } = selectCandidates(
    entries,
    { archivedIds, pinnedIds, cooldowns: new Map(Object.entries(state.sessions)) },
    cfg,
    now,
  )

  const failed = { active: 0, unknown: 0, error: 0 }

  if (cfg.dryRun) {
    for (const candidate of candidates) {
      logger.info(
        `[dry run] would archive ${candidate.id} `
        + `(idle ${hours(candidate.lastActiveAt, now)}h, source=${candidate.source})`,
      )
    }
    summarize(logger, entries.length, candidates.length, eligible, skipped, failed, cfg, trigger)
    return {
      scanned: entries.length,
      archived: 0,
      archivedIds: [],
      eligible,
      skipped,
      failed,
      dryRun: true,
      limit: cfg.maxArchivesPerRun,
      preview: previewOf(candidates, now),
    }
  }

  let archived = 0
  const justArchived = []
  for (const candidate of candidates) {
    try {
      await registry.archiveSession(candidate.id)
      archived += 1
      justArchived.push(candidate.id)
      state.sessions[candidate.id] = Date.now()
      if (cfg.logEachArchive) {
        logger.info(`archived ${candidate.id} (idle ${hours(candidate.lastActiveAt, now)}h)`)
      }
    } catch (error) {
      const kind = classifyArchiveError(error)
      failed[kind] += 1
      if (kind === 'error') {
        logger.warn(`archive ${candidate.id} failed: ${describeError(error)}`)
      }
    }
  }

  if (archived > 0) {
    if (!saveState(state)) logger.warn('cooldown state could not be persisted')
  } else if (dropped > 0) {
    saveState(state)
  }

  summarize(logger, entries.length, archived, eligible, skipped, failed, cfg, trigger)

  return {
    scanned: entries.length,
    archived,
    archivedIds: justArchived,
    eligible,
    skipped,
    failed,
    dryRun: false,
    limit: cfg.maxArchivesPerRun,
    preview: previewOf(candidates, now),
  }
}

/**
 * Put back everything the previous pass archived.
 *
 * Archiving is reversible by design — the session file is never touched — but until now the only
 * way back was to hunt the session down in the sidebar. A wrong threshold is exactly the situation
 * where the user wants one button, not a search.
 *
 * The cooldown entry is dropped for every restored session; leaving it would mean 48 hours during
 * which that session cannot be archived again, which is the opposite of what "undo" means.
 *
 * @param {object} ctx - plugin context.
 * @param {{ logger: object, runtime: { lastRun: object|null, running: boolean } }} deps
 * @returns {Promise<{ ok: boolean, undone: number, failed: number, reason?: string }>}
 */
async function undoLastRun(ctx, deps) {
  const { logger, runtime } = deps
  const last = runtime.lastRun
  const ids = Array.isArray(last?.archivedIds) ? last.archivedIds : []
  if (ids.length === 0) {
    return { ok: true, undone: 0, failed: 0, reason: 'the last pass archived nothing' }
  }

  const registry = readService(ctx, REGISTRY)
  if (!registry || typeof registry.unarchiveSession !== 'function') {
    logger.warn('workspaceRegistry not available; cannot undo the last pass')
    return { ok: false, undone: 0, failed: ids.length, reason: 'workspaceRegistry is not available' }
  }

  const state = loadState()
  let undone = 0
  let failed = 0
  for (const id of ids) {
    try {
      await registry.unarchiveSession(id)
      undone += 1
      delete state.sessions[id]
    } catch (error) {
      failed += 1
      logger.warn(`unarchive ${id} failed: ${describeError(error)}`)
    }
  }

  if (undone > 0) {
    if (!saveState(state)) logger.warn('cooldown state could not be persisted')
    runtime.lastRun = { ...last, archivedIds: [], undoneAt: Date.now() }
    logger.info(`undo: restored ${undone} session(s)${failed > 0 ? `, ${failed} failed` : ''}`)
  }

  return { ok: undone > 0 || failed === 0, undone, failed }
}

/**
 * Project the first few candidates into a shape the settings page can list.
 *
 * A count alone is not enough to trust a tool that moves the user's data: the page shows which
 * sessions are about to go, oldest first, so a wrong threshold is visible before it acts.
 *
 * @param {readonly import('./scan.js').SessionEntry[]} candidates - selected entries, oldest first.
 * @param {number} now - scan timestamp.
 * @param {number} [limit] - how many to return.
 * @returns {Array<{ id: string, idleHours: number, cwd: string | null }>}
 */
function previewOf(candidates, now, limit = 20) {
  return candidates.slice(0, limit).map((candidate) => ({
    id: candidate.id,
    idleHours: hours(candidate.lastActiveAt, now),
    cwd: candidate.cwd ?? null,
  }))
}

/**
 * Read every stored session snapshot, with an overall timeout.
 *
 * @param {{ list: (options?: { signal?: AbortSignal }) => Promise<readonly any[]> }} persistence
 * @returns {Promise<readonly any[] | null>} snapshots, or `null` on timeout.
 */
async function listSnapshots(persistence) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS)
  timer.unref?.()
  try {
    return await persistence.list({ signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted) return null
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Turn snapshots into scan entries, probing each session artifact's mtime as the
 * authoritative "last activity" signal. Headers carry no update timestamp, so a
 * file mtime is the only cheap per-session activity source; the header creation
 * time is the fallback when an artifact is missing or unreadable.
 *
 * @param {readonly any[]} snapshots - storage snapshots.
 * @returns {Promise<Array<import('./scan.js').SessionEntry & { source: string }>>}
 */
async function toEntries(snapshots) {
  const entries = []
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    const id = header?.id
    if (typeof id !== 'string' || id.length === 0) continue
    entries.push({
      id,
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
      cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
      origin: typeof header.origin === 'string' ? header.origin : undefined,
      artifactPath: typeof snapshot?.location?.path === 'string' ? snapshot.location.path : undefined,
      lastActiveAt: 0,
      source: 'createdAt',
    })
  }

  const mtimes = await mapLimit(entries, STAT_CONCURRENCY, async (entry) => {
    if (entry.artifactPath === undefined) return undefined
    try {
      const stats = await fsp.stat(entry.artifactPath)
      return stats.mtimeMs
    } catch {
      return undefined
    }
  })

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    const mtime = mtimes[index]
    if (typeof mtime === 'number' && Number.isFinite(mtime)) {
      entry.lastActiveAt = mtime
      entry.source = 'mtime'
    } else {
      entry.lastActiveAt = entry.createdAt
      entry.source = 'createdAt'
    }
    delete entry.artifactPath
  }

  return entries
}

/**
 * Run `worker` over `items` with bounded concurrency, preserving order.
 *
 * @template T, R
 * @param {readonly T[]} items - input items.
 * @param {number} limit - maximum in-flight workers.
 * @param {(item: T) => Promise<R>} worker - async work per item.
 * @returns {Promise<R[]>} results in input order.
 */
async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const runners = new Array(Math.min(limit, items.length)).fill(null).map(async () => {
    while (true) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * Classify an `archiveSession` failure without importing the error classes.
 *
 * @param {unknown} error - thrown value.
 * @returns {'active' | 'unknown' | 'error'}
 */
export function classifyArchiveError(error) {
  const errorName = typeof error === 'object' && error !== null
    ? String(error.name ?? '')
    : ''
  if (errorName === 'WorkspaceActiveSessionError') return 'active'
  if (errorName === 'WorkspaceUnknownSessionError') return 'unknown'
  const message = describeError(error)
  if (message.includes('is active')) return 'active'
  if (message.includes('unknown session')) return 'unknown'
  return 'error'
}

function configSignature(cfg) {
  return `idle>=${cfg.idleHours}h, keep>=${cfg.minSessionAgeHours}h, `
    + `every ${cfg.checkIntervalMinutes}m, cooldown ${cfg.rearchiveCooldownHours}h, `
    + `max ${cfg.maxArchivesPerRun}, dry-run=${cfg.dryRun ? 'on' : 'off'}`
}

function summarize(logger, scanned, archived, eligible, skipped, failed, cfg, trigger) {
  const verb = cfg.dryRun ? 'would archive' : 'archived'
  const failedTotal = failed.active + failed.unknown + failed.error
  // The effective thresholds ride along on every summary line: that is how an
  // operator confirms from the log alone that a saved settings change took
  // effect, without cross-referencing the patch file.
  logger.info(
    `scan (${trigger}): ${scanned} sessions, ${verb} ${archived}/${eligible}`
    + ` | cfg ${configSignature(cfg)}`
    + ` | skipped: ${describeSkips(skipped)}`
    + (failedTotal > 0
      ? ` | failed: active=${failed.active}, unknown=${failed.unknown}, error=${failed.error}`
      : ''),
  )
}

function hours(from, now) {
  return Math.round((now - from) / 36e5)
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function createLogger(ctx) {
  const sink = ctx?.logger
  const emit = level => (message) => {
    try {
      const target = sink?.[level]
      if (typeof target === 'function') target.call(sink, `[auto-archive-echo] ${message}`)
    } catch {
      /* logging must never break a scan */
    }
  }
  return { info: emit('info'), warn: emit('warn'), debug: emit('debug') }
}

export { resolveConfig, unwrapVolatile } from './config.js'
export { selectCandidates, describeSkips, isExcluded } from './scan.js'
export { loadState, saveState, stateFilePath, resolveDshHome } from './state.js'
