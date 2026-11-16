/**
 * Live configuration edits.
 *
 * The settings page writes `.volatile()` fields through accessor cells, and the
 * plugin promises those edits apply on the next scan rather than the next
 * restart. That promise is only real if `apply()` re-resolves the config on
 * each pass, so this file pins the behaviour end to end: mount with one
 * threshold, edit the cell, trigger a pass, observe the new threshold.
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { apply } from '../lib/index.js'

const HOUR = 36e5
let dir
let previousDshHome

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-archive-echo-live-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
})

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  fs.rmSync(dir, { recursive: true, force: true })
})

/**
 * A cell shaped exactly like the schema runtime's volatile accessor: a `get()`
 * plus one own symbol, so `unwrapVolatile()` treats it as live.
 */
function cell(read) {
  return { get: read, [Symbol('cosmokit.volatile.write')]: () => {} }
}

function fakeHost(sessions) {
  const snapshots = sessions.map((session) => {
    const file = path.join(dir, `${session.id}.jsonl.zstd`)
    fs.writeFileSync(file, 'x')
    const stamp = (Date.now() - session.idleHours * HOUR) / 1000
    fs.utimesSync(file, stamp, stamp)
    return {
      header: { id: session.id, createdAt: Date.now() - (session.idleHours + 1) * HOUR },
      revision: 'r',
      sizeBytes: 1,
      location: { kind: 'jsonl', path: file },
    }
  })

  const archivedCalls = []
  const handlers = new Map()
  const ctx = {
    sessionPersistence: { list: async () => snapshots },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      archiveSession: async (id) => { archivedCalls.push(id) },
    },
    logger: { info() {}, warn() {}, debug() {} },
    on(event, handler) { handlers.set(event, handler) },
    effect() {},
  }
  return { ctx, archivedCalls, handlers }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 30))

describe('live config', () => {
  it('uses a threshold changed through a volatile cell on the next pass', async () => {
    const host = fakeHost([{ id: 'fifty', idleHours: 50 }])
    let idleHours = 72

    apply(host.ctx, {
      idleHours: cell(() => idleHours),
      minSessionAgeHours: 0,
      startupDelaySeconds: 0,
      checkIntervalMinutes: 600,
      maxArchivesPerRun: 10,
    })

    // The mounted pass runs with 72h: a 50h-idle session is not old enough.
    await flush()
    assert.deepEqual(host.archivedCalls, [], 'nothing archived at the initial threshold')

    // The settings page lowers the threshold; the same session is now stale.
    idleHours = 10
    host.handlers.get('auto-archive-echo/run')()
    await flush()

    assert.deepEqual(host.archivedCalls, ['fifty'])
  })

  it('keeps scanning after a bad live edit instead of dying', async () => {
    const host = fakeHost([{ id: 'fifty', idleHours: 50 }])
    let idleHours = 72

    apply(host.ctx, {
      idleHours: cell(() => idleHours),
      minSessionAgeHours: 0,
      startupDelaySeconds: 0,
      checkIntervalMinutes: 600,
      maxArchivesPerRun: 10,
    })
    await flush()

    // A value the schema would normally reject must not stop the loop.
    idleHours = 'not-a-number'
    host.handlers.get('auto-archive-echo/run')()
    await flush()
    assert.deepEqual(host.archivedCalls, [], 'the rejected pass archives nothing')

    idleHours = 5
    host.handlers.get('auto-archive-echo/run')()
    await flush()
    assert.deepEqual(host.archivedCalls, ['fifty'], 'a later valid pass still works')
  })

  it('refuses an invalid initial config at mount', () => {
    const host = fakeHost([])
    assert.throws(
      () => apply(host.ctx, { idleHours: 0 }),
      /idleHours must be within/,
    )
  })
})
