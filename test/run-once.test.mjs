import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { apply, classifyArchiveError, runOnce } from '../lib/index.js'
import { loadState } from '../lib/state.js'
import { resolveConfig } from '../lib/config.js'

const HOUR = 36e5
let dir
let previousDshHome

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-archive-echo-run-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
})

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * Build a fake host context. Every session gets a real artifact file whose
 * mtime is set to `idleHours` ago, exactly like the jsonl backend's mtimes.
 */
function fakeHost(sessions, { archived = [], pinned = [], onArchive } = {}) {
  const snapshots = sessions.map((session) => {
    const file = path.join(dir, `${session.id}.jsonl.zstd`)
    fs.writeFileSync(file, 'x')
    const stamp = (Date.now() - session.idleHours * HOUR) / 1000
    fs.utimesSync(file, stamp, stamp)
    return {
      header: {
        id: session.id,
        createdAt: Date.now() - (session.idleHours + 1) * HOUR,
        cwd: session.cwd,
        origin: session.origin,
      },
      revision: 'r',
      sizeBytes: 1,
      location: { kind: 'jsonl', path: file },
    }
  })

  const archivedCalls = []
  const ctx = {
    sessionPersistence: { list: async () => snapshots },
    workspaceRegistry: {
      archivedSessionIds: archived,
      pinnedSessionIds: pinned,
      archiveSession: async (id) => {
        if (onArchive) await onArchive(id)
        archivedCalls.push(id)
      },
    },
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
  }
  return { ctx, archivedCalls }
}

const silentLogger = { info() {}, warn() {}, debug() {} }

describe('runOnce', () => {
  it('archives only sessions past the idle threshold', async () => {
    const host = fakeHost([
      { id: 'stale', idleHours: 200 },
      { id: 'fresh', idleHours: 1 },
    ])
    const result = await runOnce(host.ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)

    assert.equal(result.archived, 1)
    assert.deepEqual(host.archivedCalls, ['stale'])
    assert.equal(result.skipped.notIdle, 1)
  })

  it('returns a preview naming the sessions the pass would touch', async () => {
    const host = fakeHost([
      { id: 'first', idleHours: 300, cwd: 'D:/work/alpha' },
      { id: 'second', idleHours: 200, cwd: 'D:/work/beta' },
      { id: 'third', idleHours: 100, cwd: 'D:/work/gamma' },
    ])
    const cfg = resolveConfig({ idleHours: 72, minSessionAgeHours: 1, maxArchivesPerRun: 2 })
    const result = await runOnce(host.ctx, cfg, silentLogger, { trigger: 'manual' })

    assert.equal(result.eligible, 3)
    assert.equal(result.archived, 2, 'the cap still limits the pass itself')
    // The preview lists what this pass selected, oldest first, so the UI can name the victims.
    assert.deepEqual(result.preview.map((item) => item.id), ['first', 'second'])
    assert.deepEqual(result.preview.map((item) => item.cwd), ['D:/work/alpha', 'D:/work/beta'])
    assert.ok(result.preview[0].idleHours >= 300, 'idle hours are measured, not guessed')
  })

  it('caps the preview list so a huge backlog cannot flood the page', async () => {
    const sessions = []
    for (let index = 0; index < 25; index += 1) {
      sessions.push({ id: `s${String(index).padStart(2, '0')}`, idleHours: 500 - index })
    }
    const host = fakeHost(sessions)
    const cfg = resolveConfig({ idleHours: 72, minSessionAgeHours: 1, maxArchivesPerRun: 100 })
    const result = await runOnce(host.ctx, cfg, silentLogger)
    assert.equal(result.preview.length, 20)
    assert.equal(result.archived, 25)
  })

  it('skips pinned and already-archived sessions', async () => {
    const host = fakeHost(
      [
        { id: 'pinned', idleHours: 200 },
        { id: 'archived', idleHours: 200 },
        { id: 'target', idleHours: 200 },
      ],
      { pinned: ['pinned'], archived: ['archived'], onArchive: () => {} },
    )
    await runOnce(host.ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)
    assert.deepEqual(host.archivedCalls, ['target'])
  })

  it('skips delegated child sessions by default', async () => {
    const host = fakeHost([
      { id: 'child', idleHours: 200, origin: 'subagent' },
      { id: 'parent', idleHours: 200 },
    ])
    await runOnce(host.ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)
    assert.deepEqual(host.archivedCalls, ['parent'])
  })

  it('archives nothing in dry-run mode', async () => {
    const host = fakeHost([{ id: 'stale', idleHours: 200 }])
    const result = await runOnce(
      host.ctx,
      resolveConfig({ idleHours: 72, minSessionAgeHours: 1, dryRun: true }),
      silentLogger,
    )
    assert.equal(result.dryRun, true)
    assert.equal(result.archived, 0)
    assert.deepEqual(host.archivedCalls, [])
    assert.equal(result.eligible, 1)
  })

  it('records the cooldown so a reopened session is not re-archived immediately', async () => {
    const cfg = resolveConfig({ idleHours: 72, minSessionAgeHours: 1, rearchiveCooldownHours: 48 })
    const first = fakeHost([{ id: 'stale', idleHours: 200 }])
    await runOnce(first.ctx, cfg, silentLogger)
    assert.equal(loadState().sessions.stale !== undefined, true)

    // Same session, still idle, but now inside the cooldown window.
    const second = fakeHost([{ id: 'stale', idleHours: 200 }])
    const result = await runOnce(second.ctx, cfg, silentLogger)
    assert.deepEqual(second.archivedCalls, [])
    assert.equal(result.skipped.cooldown, 1)
  })

  it('treats an active session as a skip, not a failure', async () => {
    const host = fakeHost(
      [{ id: 'busy', idleHours: 200 }],
      {
        onArchive: async () => {
          const error = new Error("cannot archive session 'busy': the session is active (turn)")
          error.name = 'WorkspaceActiveSessionError'
          throw error
        },
      },
    )
    const result = await runOnce(host.ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)
    assert.equal(result.archived, 0)
    assert.equal(result.failed.active, 1)
    assert.equal(loadState().sessions.busy, undefined)
  })

  it('keeps going when one archive throws an unexpected error', async () => {
    let first = true
    const host = fakeHost(
      [
        { id: 'boom', idleHours: 300 },
        { id: 'ok', idleHours: 200 },
      ],
      {
        onArchive: async () => {
          if (!first) return
          first = false
          throw new Error('disk on fire')
        },
      },
    )
    const result = await runOnce(host.ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)
    assert.equal(result.archived, 1)
    assert.equal(result.failed.error, 1)
    assert.deepEqual(host.archivedCalls, ['ok'])
  })

  it('falls back to header creation time when the artifact is missing', async () => {
    const missing = path.join(dir, 'gone.jsonl.zstd')
    const ctx = {
      sessionPersistence: {
        list: async () => [{
          header: { id: 'orphan', createdAt: Date.now() - 500 * HOUR },
          revision: 'r',
          location: { kind: 'jsonl', path: missing },
        }],
      },
      workspaceRegistry: {
        archivedSessionIds: [],
        pinnedSessionIds: [],
        archiveSession: async () => {},
      },
      logger: { info() {}, warn() {}, debug() {} },
      on() {},
    }
    const result = await runOnce(ctx, resolveConfig({ idleHours: 72, minSessionAgeHours: 1 }), silentLogger)
    assert.equal(result.scanned, 1)
    assert.equal(result.archived, 1)
  })

  it('returns null when the host services are not ready', async () => {
    const ctx = { logger: silentLogger, on() {} }
    assert.equal(await runOnce(ctx, resolveConfig(), silentLogger), null)
  })
})

describe('classifyArchiveError', () => {
  it('recognises the workspace error classes by name', () => {
    const active = new Error('x')
    active.name = 'WorkspaceActiveSessionError'
    assert.equal(classifyArchiveError(active), 'active')

    const unknown = new Error('y')
    unknown.name = 'WorkspaceUnknownSessionError'
    assert.equal(classifyArchiveError(unknown), 'unknown')
  })

  it('falls back to message sniffing for a renamed class', () => {
    const error = new Error("cannot archive session 'a': the session is active (turn)")
    error.name = 'SomethingRenamed'
    assert.equal(classifyArchiveError(error), 'active')
  })

  it('treats anything else as a hard error', () => {
    assert.equal(classifyArchiveError(new Error('disk on fire')), 'error')
    assert.equal(classifyArchiveError('nope'), 'error')
  })
})

describe('apply', () => {
  it('runs a pass after the startup delay and stops on dispose', async () => {
    const host = fakeHost([{ id: 'stale', idleHours: 200 }])
    const disposers = []
    host.ctx.effect = (execute) => {
      disposers.push(execute())
    }

    apply(host.ctx, {
      idleHours: 72,
      minSessionAgeHours: 1,
      startupDelaySeconds: 0.05,
      checkIntervalMinutes: 60,
    })

    await sleep(300)
    assert.deepEqual(host.archivedCalls, ['stale'])

    // The timer must be released through the plugin's own lifecycle.
    assert.equal(disposers.length, 1)
    assert.equal(typeof disposers[0], 'function')
    disposers[0]()
  })

  it('falls back to the dispose event when ctx.effect is absent', () => {
    const host = fakeHost([])
    const handlers = new Map()
    host.ctx.on = (event, handler) => {
      handlers.set(event, handler)
    }
    apply(host.ctx, { startupDelaySeconds: 60 })
    assert.equal(typeof handlers.get('dispose'), 'function')
    assert.equal(typeof handlers.get('auto-archive-echo/run'), 'function')
    handlers.get('dispose')()
  })

  it('schedules nothing when disabled', async () => {
    const host = fakeHost([{ id: 'stale', idleHours: 200 }])
    apply(host.ctx, { enabled: false, startupDelaySeconds: 0.05 })
    await sleep(200)
    assert.deepEqual(host.archivedCalls, [])
  })

  it('rejects an invalid configuration at load time', () => {
    const host = fakeHost([])
    assert.throws(() => apply(host.ctx, { idleHour: 1 }), /unknown config key/)
  })
})

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}
