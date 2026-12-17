/**
 * Covers the fenced HTTP route behind the "Scan now" button.
 *
 * The settings page cannot reach the host directly, so a broken route means the button is dead with
 * no visible clue. These tests mount apply() with a stub web server and drive real request objects
 * through the registered handler.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { apply } from '../lib/index.js'

/** Minimal IncomingMessage stand-in: stream events plus the fields the handler reads. */
function makeRequest(method, url, body, headers) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers ?? {}
  // Deliver the body on the next tick, the way a real socket does.
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  return req
}

/** Minimal ServerResponse stand-in that records everything written to it. */
function makeResponse() {
  const res = {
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
  return res
}

/**
 * Mount the plugin against a stub host and capture the registered route.
 *
 * @param {{ snapshotCount?: number, requestRejection?: (req: object) => unknown, admit?: (req: object) => unknown, omitConnection?: boolean }} [options]
 */
function mount(options = {}) {
  const routes = []
  const archives = []
  const logs = []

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
    connection: options.omitConnection
      ? undefined
      : (options.admit
        ? { admit: options.admit }
        : { requestRejection: options.requestRejection ?? (() => undefined) }),
    sessionPersistence: {
      async list() {
        return []
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async archiveSession(id) {
        archives.push(id)
      },
    },
  }

  apply(ctx, { idleHours: 12 })

  return { routes, archives, logs, ctx }
}

async function call(route, method, path, body, headers, peer) {
  const res = makeResponse()
  await route.handler(makeRequest(method, path, body, headers), res, peer)
  return res
}

test('registers one prefix route for the manual trigger', () => {
  const { routes } = mount()
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/auto-archive-echo/api')
  assert.equal(typeof routes[0].handler, 'function')
})

test('POST run answers with the scan summary', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.ok, true)
  assert.equal(payload.result.scanned, 0)
  assert.equal(payload.result.archived, 0)
  assert.equal(payload.result.dryRun, false)
  assert.ok(payload.lastRun, 'the last run must be remembered for the UI')
  assert.ok(Array.isArray(payload.result.preview), 'the UI needs the candidate list, not just a count')
})

test('POST run accepts an empty body', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run')
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
})

test('rejects a non-POST run', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'GET', '/auto-archive-echo/api/run')
  assert.equal(res.statusCode, 405)
  assert.equal(res.json().ok, false)
})

test('rejects a request the host admission layer fences off', async () => {
  const { routes } = mount({ requestRejection: () => ({ code: 'cross-site' }) })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().ok, false)
})

test('passes when hosts answer admit() with a peer instead of requestRejection', async () => {
  const calls = []
  const { routes } = mount({
    admit: (req) => {
      calls.push(req)
      return { peer: { id: 'browser' } }
    },
  })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.match(calls[0].url, /^http:\/\/localhost\/auto-archive-echo\/api\/run$/)
})

test('accepts the host-admitted peer without repeating connection.admit()', async () => {
  let admitCalls = 0
  const { routes } = mount({
    admit: () => {
      admitCalls += 1
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  })
  const peer = { principal: { kind: 'owner' } }

  const last = await call(routes[0], 'GET', '/auto-archive-echo/api/last', undefined, undefined, peer)
  assert.equal(last.statusCode, 200, 'GET /last must not invoke the duplicate admission path')

  const run = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}', undefined, peer)
  assert.equal(run.statusCode, 200)
  assert.equal(run.json().ok, true)
  assert.equal(admitCalls, 0)
})

test('rejects a request without a host peer when connection.admit() throws', async () => {
  const { routes } = mount({
    admit: () => {
      throw new Error('cannot get property "connection.authentication" without inject')
    },
  })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().ok, false)
})

test('rejects when hosts answer admit() with a rejection status', async () => {
  const { routes } = mount({ admit: () => ({ rejection: 403 }) })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  assert.equal(res.statusCode, 403)
  assert.equal(res.json().ok, false)
})

test('fails closed when the host exposes no admission service', async () => {
  const { routes } = mount({ omitConnection: true })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  assert.equal(res.statusCode, 403, 'without the admission service a bare request must not pass')
  assert.equal(res.json().ok, false)
})

test('still serves a same-origin browser call when the admission service is absent', async () => {
  const { routes } = mount({ omitConnection: true })
  const res = await call(
    routes[0],
    'POST',
    '/auto-archive-echo/api/run',
    '{}',
    { 'sec-fetch-site': 'same-origin' },
  )
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
})

test('accepts a matching Origin when no fetch metadata is present', async () => {
  const { routes } = mount({ omitConnection: true })
  const res = await call(
    routes[0],
    'POST',
    '/auto-archive-echo/api/run',
    '{}',
    { origin: 'http://127.0.0.1:7821', host: '127.0.0.1:7821' },
  )
  assert.equal(res.statusCode, 200)
})

test('rejects a foreign Origin when no fetch metadata is present', async () => {
  const { routes } = mount({ omitConnection: true })
  const res = await call(
    routes[0],
    'POST',
    '/auto-archive-echo/api/run',
    '{}',
    { origin: 'https://evil.example', host: '127.0.0.1:7821' },
  )
  assert.equal(res.statusCode, 403)
})

test('answers 404 for an unknown method', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/nope', '{}')
  assert.equal(res.statusCode, 404)
  assert.equal(res.json().ok, false)
})

test('GET last reports the previous run', async () => {
  const { routes } = mount()
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  const res = await call(routes[0], 'GET', '/auto-archive-echo/api/last')
  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.running, false)
  assert.equal(payload.lastRun.scanned, 0)
})

test('rejects a malformed body instead of scanning', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{not json')
  assert.equal(res.statusCode, 500)
  assert.match(res.json().error, /JSON/)
})

test('registers the route even when automatic scans are disabled', () => {
  const routes = []
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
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
  }

  apply(ctx, { enabled: false })

  assert.equal(routes.length, 1, 'a disabled schedule must still allow a manual pass')
})

test('skips the route when the harness has no web server', () => {
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn) {
      fn()
      return () => {}
    },
    on() {},
  }

  assert.doesNotThrow(() => apply(ctx, {}))
})

test('a preview pass overrides the saved dry-run setting for one run only', async () => {
  const { routes, ctx } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{"dryRun":true}')

  assert.equal(res.statusCode, 200)
  const payload = res.json()
  assert.equal(payload.result.dryRun, true, 'the explicit override must win over the configuration')
  assert.equal(payload.result.archived, 0, 'a preview never archives')
  // The stored configuration must be untouched: the Settings page owns that value.
  assert.equal(ctx.workspaceRegistry.archivedSessionIds.length, 0)
})

test('the run summary carries the per-run ceiling the UI needs to explain over-limit skips', async () => {
  const { routes } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  const payload = res.json()
  assert.equal(payload.result.limit, 100, 'defaults to the configured per-run ceiling')
  assert.equal(typeof payload.result.eligible, 'number')
})
