/**
 * Covers `POST /auto-archive-echo/api/undo` — putting back what the last pass archived.
 *
 * Archiving is reversible only if the plugin remembers what it moved, so the run result carries
 * the ids and the route replays them through `unarchiveSession()`. The cooldown entry has to go
 * with them: leaving it would mean 48 hours during which the restored session cannot be archived
 * again, which is the opposite of undoing.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { apply } from '../lib/index.js'
import { loadState } from '../lib/state.js'

const HOUR = 36e5
let dir
let previousDshHome

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-archive-echo-undo-'))
  previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
})

afterEach(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  fs.rmSync(dir, { recursive: true, force: true })
})

function makeRequest(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = { 'sec-fetch-site': 'same-origin' }
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  return req
}

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value
    },
    end(chunk) {
      if (chunk !== undefined) this.body += String(chunk)
      this.finished = true
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

/**
 * Mount the plugin with `sessions` visible to a scan and an unarchive hook that records calls.
 *
 * @param {{ sessions?: Array<{ id: string, idleHours: number }>, canUnarchive?: boolean, failUnarchive?: (id: string) => boolean }} [options]
 */
function mount(options = {}) {
  const sessions = options.sessions ?? []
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

  const routes = []
  const archived = []
  const unarchived = []
  const logs = []

  const registry = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    async archiveSession(id) {
      archived.push(id)
    },
  }
  if (options.canUnarchive !== false) {
    registry.unarchiveSession = async (id) => {
      if (options.failUnarchive && options.failUnarchive(id)) throw new Error('registry said no')
      unarchived.push(id)
    }
  }

  const ctx = {
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      debug: (message) => logs.push(['debug', message]),
    },
    effect(fn) {
      fn()
      return () => {}
    },
    on() {},
    webServer: {
      register(spec) {
        routes.push(spec)
        return () => {}
      },
    },
    connection: { requestRejection: () => undefined },
    sessionPersistence: { list: async () => snapshots },
    workspaceRegistry: registry,
  }

  apply(ctx, { idleHours: 1, minSessionAgeHours: 0, maxArchivesPerRun: 0 })

  return { routes, archived, unarchived, logs }
}

async function call(route, method, url, body) {
  const res = makeResponse()
  await route.handler(makeRequest(method, url, body), res)
  return res
}

function run(route) {
  return call(route, 'POST', '/auto-archive-echo/api/run', '{"dryRun":false}')
}

function undo(route) {
  return call(route, 'POST', '/auto-archive-echo/api/undo')
}

describe('POST /undo', () => {
  it('restores every session the previous pass archived', async () => {
    const host = mount({
      sessions: [
        { id: 'old-a', idleHours: 200 },
        { id: 'old-b', idleHours: 300 },
      ],
    })
    const route = host.routes[0]

    const ran = await run(route)
    assert.equal(ran.statusCode, 200)
    assert.deepEqual(host.archived.sort(), ['old-a', 'old-b'])
    assert.equal(ran.json().result.archivedIds.length, 2)

    const undone = await undo(route)
    assert.equal(undone.statusCode, 200)
    assert.equal(undone.json().undone, 2)
    assert.equal(undone.json().failed, 0)
    assert.deepEqual(host.unarchived.sort(), ['old-a', 'old-b'])
  })

  it('clears the run so the same sessions can be archived again', async () => {
    const host = mount({ sessions: [{ id: 'old-a', idleHours: 200 }] })
    const route = host.routes[0]

    await run(route)
    const undone = await undo(route)
    assert.equal(undone.json().lastRun.archivedIds.length, 0)
  })

  it('drops the cooldown entry for every restored session', async () => {
    const host = mount({ sessions: [{ id: 'old-a', idleHours: 200 }] })
    const route = host.routes[0]

    await run(route)
    assert.ok(loadState().sessions['old-a'], 'the archive must have recorded a cooldown')

    await undo(route)
    assert.equal(loadState().sessions['old-a'], undefined)
  })

  it('answers 200 with nothing undone when the last pass archived nothing', async () => {
    const host = mount({ sessions: [{ id: 'fresh', idleHours: 0.1 }] })
    const route = host.routes[0]

    await run(route)
    const undone = await undo(route)
    assert.equal(undone.statusCode, 200)
    assert.equal(undone.json().undone, 0)
    assert.equal(undone.json().reason, 'the last pass archived nothing')
  })

  it('keeps going when one restore fails and reports the count', async () => {
    const host = mount({
      sessions: [
        { id: 'old-a', idleHours: 200 },
        { id: 'old-b', idleHours: 300 },
      ],
      failUnarchive: (id) => id === 'old-a',
    })
    const route = host.routes[0]

    await run(route)
    const undone = await undo(route)
    assert.equal(undone.json().undone, 1)
    assert.equal(undone.json().failed, 1)
    assert.deepEqual(host.unarchived, ['old-b'])
    assert.ok(
      host.logs.some(([level, message]) => level === 'warn' && message.includes('unarchive old-a failed')),
      'a failed restore must be logged',
    )
  })

  it('answers 503 when the host cannot restore anything', async () => {
    const host = mount({ sessions: [{ id: 'old-a', idleHours: 200 }], canUnarchive: false })
    const route = host.routes[0]

    await run(route)
    const undone = await undo(route)
    assert.equal(undone.statusCode, 503)
    assert.equal(undone.json().failed, 1)
  })

  it('rejects a non-POST undo', async () => {
    const host = mount()
    const res = await call(host.routes[0], 'GET', '/auto-archive-echo/api/undo')
    assert.equal(res.statusCode, 405)
  })
})
