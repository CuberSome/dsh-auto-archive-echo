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

import { resolveConfig } from './config.js'
import { describeSkips, selectCandidates } from './scan.js'
import { loadState, pruneCooldowns, saveState } from './state.js'

/** cordis plugin name. */
export const name = 'auto-archive-echo'

/** How many session files to `stat` at once during a scan. */
const STAT_CONCURRENCY = 32

/** Abort a whole storage listing that takes longer than this. */
const LIST_TIMEOUT_MS = 120_000

/** Discovery names for the two host services the plugin reads. */
const PERSISTENCE = 'sessionPersistence'
const REGISTRY = 'workspaceRegistry'

/**
 * Mount the plugin. Schedules the scan loop and returns immediately; the host
 * keeps the module alive through its plugin tree.
 *
 * @param {object} ctx - cordis context supplied by the host.
 * @param {Record<string, unknown>} [config] - raw configuration from the profile patch.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  const logger = createLogger(ctx)

  if (!cfg.enabled) {
    logger.info('disabled by config; no scan scheduled')
    return
  }

  let stopped = false
  let timer

  const tick = async () => {
    if (stopped) return
    try {
      await runOnce(ctx, cfg, logger)
    } catch (error) {
      logger.warn(`scan failed: ${describeError(error)}`)
    }
    schedule(cfg.intervalMs)
  }

  const schedule = (delayMs) => {
    if (stopped) return
    timer = setTimeout(tick, delayMs)
    // Never keep the process alive just for a maintenance scan.
    timer.unref?.()
  }

  // Manual trigger from another plugin or a console: `ctx.emit('auto-archive-echo/run')`.
  ctx.on?.('auto-archive-echo/run', () => {
    if (stopped) return
    runOnce(ctx, cfg, logger).catch(error => logger.warn(`manual scan failed: ${describeError(error)}`))
  })

  // Tie the timer to the plugin's own lifecycle. `ctx.effect` is cordis's
  // disposal hook; `ctx.on('dispose')` is the fallback for a context that does
  // not expose it.
  const dispose = () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'auto-archive-echo: scan timer')
  } else {
    ctx.on?.('dispose', dispose)
  }

  logger.info(
    `armed: idleHours=${cfg.idleHours}, interval=${cfg.checkIntervalMinutes}m, `
    + `minAge=${cfg.minSessionAgeHours}h, cooldown=${cfg.rearchiveCooldownHours}h`
    + `${cfg.dryRun ? ', DRY RUN' : ''}`,
  )
  schedule(cfg.startupDelayMs)
}

/**
 * Run one archive pass. Exported for tests and for a manual trigger.
 *
 * @param {object} ctx - cordis context.
 * @param {object} cfg - resolved configuration.
 * @param {{ info: (m: string) => void, warn: (m: string) => void, debug: (m: string) => void }} logger
 * @returns {Promise<null | { scanned: number, archived: number, eligible: number, skipped: object, failed: object, dryRun: boolean }>}
 *   `null` when the host services were not ready yet.
 */
export async function runOnce(ctx, cfg, logger) {
  const persistence = ctx[PERSISTENCE]
  const registry = ctx[REGISTRY]

  if (!persistence || typeof persistence.list !== 'function') {
    logger.debug('sessionPersistence not available yet; skipping this pass')
    return null
  }
  if (!registry || typeof registry.archiveSession !== 'function') {
    logger.debug('workspaceRegistry not available yet; skipping this pass')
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
    summarize(logger, entries.length, candidates.length, eligible, skipped, failed, cfg)
    return {
      scanned: entries.length,
      archived: 0,
      eligible,
      skipped,
      failed,
      dryRun: true,
    }
  }

  let archived = 0
  for (const candidate of candidates) {
    try {
      await registry.archiveSession(candidate.id)
      archived += 1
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

  summarize(logger, entries.length, archived, eligible, skipped, failed, cfg)

  return {
    scanned: entries.length,
    archived,
    eligible,
    skipped,
    failed,
    dryRun: false,
  }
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

function summarize(logger, scanned, archived, eligible, skipped, failed, cfg) {
  const verb = cfg.dryRun ? 'would archive' : 'archived'
  const failedTotal = failed.active + failed.unknown + failed.error
  logger.info(
    `scan: ${scanned} sessions, ${verb} ${archived}/${eligible}`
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

export { resolveConfig } from './config.js'
export { selectCandidates, describeSkips, isExcluded } from './scan.js'
export { loadState, saveState, stateFilePath, resolveDshHome } from './state.js'
