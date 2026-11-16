/**
 * Covers what the plugin writes to the host log.
 *
 * When an archive pass misbehaves there is nothing to debug from except the log, so the log has to
 * answer three questions on its own: who started this pass, what thresholds were actually in
 * force, and why was a request turned away. These tests pin that wording down.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { apply } from '../lib/index.js'

function makeRequest(method, url, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = {}
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  return req
}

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
 * Mount the plugin with a capturing logger.
 *
 * @param {{ requestRejection?: (req: object) => unknown, config?: object }} [options]
 */
function mount(options = {}) {
  const routes = []
  const logs = []
  const config = options.config ?? { idleHours: 12 }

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
    connection: { requestRejection: options.requestRejection ?? (() => undefined) },
    sessionPersistence: {
      async list() {
        // A real listing takes long enough for a second click to arrive mid-pass.
        if (options.slowList) await new Promise(resolve => setTimeout(resolve, 25))
        return []
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async archiveSession() {},
    },
  }

  apply(ctx, config)

  return { routes, logs, config }
}

async function call(route, method, path, body) {
  const res = makeResponse()
  await route.handler(makeRequest(method, path, body), res)
  return res
}

const messages = (logs, level) => logs.filter(([l]) => l === level).map(([, m]) => m)
const all = (logs) => logs.map(([, m]) => m)

test('logs the effective thresholds when the plugin arms', () => {
  const { logs } = mount()
  const armed = messages(logs, 'info').find(m => m.includes('armed:'))
  assert.ok(armed, 'mounting must announce the schedule')
  assert.match(armed, /idleHours=12/)
  assert.match(armed, /interval=30m/)
  assert.match(armed, /cooldown=48h/)
})

test('names the trigger in the scan summary so the log says who ran it', async () => {
  const { routes, logs } = mount()
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  const summary = messages(logs, 'info').find(m => m.includes('scan ('))
  assert.ok(summary, 'a completed pass must summarise itself')
  assert.match(summary, /scan \(manual\): 0 sessions/)
  assert.match(summary, /cfg idle>=12h, keep>=24h/)
  assert.match(summary, /dry-run=off/)
  assert.match(summary, /skipped:/)
})

test('announces a manual run before the scan starts', async () => {
  const { routes, logs } = mount()
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  const requested = messages(logs, 'info').findIndex(
    m => m.endsWith('manual scan requested from the settings page'),
  )
  const summary = messages(logs, 'info').findIndex(m => m.includes('scan ('))
  assert.ok(requested >= 0, 'the request itself must be logged, not only its result')
  assert.ok(requested < summary, 'the request line comes before the summary')
})

test('notes when the button forces dry-run on for one pass', async () => {
  const { routes, logs } = mount({ config: { idleHours: 12, dryRun: false } })
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{"dryRun":true}')

  assert.ok(
    messages(logs, 'info').some(m => m.includes('dry-run forced on')),
    'a one-off dry-run override must be visible in the log',
  )
  const summary = messages(logs, 'info').find(m => m.includes('scan ('))
  assert.match(summary, /dry-run=on/)
})

test('reports a configuration change once the saved value differs', async () => {
  const { routes, logs, config } = mount()
  config.idleHours = 200
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  const changed = messages(logs, 'info').find(m => m.includes('configuration changed: '))
  assert.ok(changed, 'a saved settings edit must leave an audit line')
  assert.match(changed, /idle>=12h/)
  assert.match(changed, /-> idle>=200h/)
})

test('does not repeat the change line when nothing moved', async () => {
  const { routes, logs } = mount()
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  const changes = messages(logs, 'info').filter(m => m.includes('configuration changed: '))
  assert.equal(changes.length, 0)
})

test('warns when the host admission layer fences a request off', async () => {
  const { routes, logs } = mount({ requestRejection: () => ({ code: 'cross-site' }) })
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  assert.ok(
    messages(logs, 'warn').some(m => m.includes('rejected a cross-site request')),
    'a rejected request must not be silent',
  )
})

test('warns when a manual run cannot reach the host services yet', async () => {
  const logs = []
  const routes = []
  const ctx = {
    logger: {
      info: () => {},
      warn: (message) => logs.push(['warn', message]),
      debug: () => {},
    },
    effect(fn) {
      fn()
      return () => {}
    },
    on() {},
    webServer: {
      register(spec) {
        routes.push(spec)
      },
    },
    connection: { requestRejection: () => undefined },
    // Both services the scan needs are missing, the way they are during boot.
  }

  apply(ctx, { enabled: false })
  await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  assert.ok(
    logs.some(([, m]) => m.includes('manual scan did not run')),
    'a manual pass that silently did nothing must say so',
  )
})

test('keeps a double click out of the log as an error', async () => {
  const { routes, logs } = mount({ slowList: true })
  // Two overlapping runs: the second one must lose cleanly.
  const both = await Promise.all([
    call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}'),
    call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}'),
  ])

  const statuses = both.map(res => res.statusCode).sort()
  assert.deepEqual(statuses, [200, 409])
  assert.ok(
    messages(logs, 'info').some(m => m.includes('a scan is already running')),
    'a busy answer is routine, so it is logged at info and not as a failure',
  )
  assert.equal(
    messages(logs, 'warn').filter(m => m.includes('a scan is already running')).length,
    0,
  )
})

test('logs an unknown trigger method at debug level only', async () => {
  const { routes, logs } = mount()
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/nope', '{}')

  assert.equal(res.statusCode, 404)
  assert.ok(messages(logs, 'debug').some(m => m.includes('unknown method')))
  assert.equal(messages(logs, 'warn').length, 0)
})

test('every log line carries the plugin prefix', () => {
  const { logs } = mount()
  assert.ok(all(logs).length > 0)
  for (const message of all(logs)) {
    assert.ok(message.startsWith('[auto-archive-echo] '), `unprefixed log line: ${message}`)
  }
})

test('a logger that throws never breaks the pass', async () => {
  const routes = []
  const ctx = {
    logger: {
      info() {
        throw new Error('sink exploded')
      },
      warn() {
        throw new Error('sink exploded')
      },
      debug() {
        throw new Error('sink exploded')
      },
    },
    effect(fn) {
      fn()
      return () => {}
    },
    on() {},
    webServer: {
      register(spec) {
        routes.push(spec)
      },
    },
    connection: { requestRejection: () => undefined },
    sessionPersistence: {
      async list() {
        return []
      },
    },
    workspaceRegistry: {
      archivedSessionIds: [],
      pinnedSessionIds: [],
      async archiveSession() {},
    },
  }

  apply(ctx, { idleHours: 12 })
  const res = await call(routes[0], 'POST', '/auto-archive-echo/api/run', '{}')

  assert.equal(res.statusCode, 200, 'logging is not allowed to fail a scan')
  assert.equal(res.json().result.scanned, 0)
})
