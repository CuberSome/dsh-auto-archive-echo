/**
 * Regression guard for the cordis service declaration.
 *
 * Two separate failures led here, and both are silent in the UI — the settings page renders fine
 * while every scan dies:
 *
 *   1. No `inject` export at all → "cannot get property \"sessionPersistence\" without inject".
 *   2. `inject = { optional: [...] }` → cordis reads a plugin's inject as a
 *      **service name → intercept config** map, so that declares a service literally named
 *      "optional" and every real read throws the same error.
 *
 * The plugin therefore declares an empty array and reads through `readService()`, which uses the
 * `ctx.get()` path cordis provides for "read without the inject requirement".
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../lib/index.js'

test('exports a valid, empty inject declaration', () => {
  assert.equal(plugin.name, 'auto-archive-echo')
  assert.equal(typeof plugin.apply, 'function')

  assert.ok(Array.isArray(plugin.inject), 'inject must be an array of service names')
  assert.deepEqual(plugin.inject, [], 'nothing may be declared required, or a lean harness cannot mount us')
})

test('inject is not the shape cordis would misread as a service map', () => {
  // A stray `{ optional: [...] }` is exactly the bug this guards against.
  assert.equal(Object.prototype.hasOwnProperty.call(plugin.inject, 'optional'), false)
})

test('readService prefers ctx.get and never throws on a missing service', () => {
  const fake = { get: (name) => (name === 'a' ? { id: 'from-get' } : undefined) }
  assert.deepEqual(plugin.readService(fake, 'a'), { id: 'from-get' })
  assert.equal(plugin.readService(fake, 'missing'), undefined)
})

test('readService falls back to a property read when get() is absent', () => {
  const fake = { webServer: { register() {} } }
  assert.equal(plugin.readService(fake, 'webServer'), fake.webServer)
})

test('readService swallows a throwing property read', () => {
  const fake = {
    get() {
      throw new Error('registry exploded')
    },
    get sessionPersistence() {
      throw new Error('cannot get property "sessionPersistence" without inject')
    },
  }
  assert.equal(plugin.readService(fake, 'sessionPersistence'), undefined)
})

test('every service the scan needs is read through readService', async () => {
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect(fn) {
      fn()
      return () => {}
    },
    on() {},
    // No inject declarations anywhere: only get() answers.
    get(name) {
      if (name === 'sessionPersistence') return { async list() { return [] } }
      if (name === 'workspaceRegistry') {
        return { archivedSessionIds: [], pinnedSessionIds: [], async archiveSession() {} }
      }
      return undefined
    },
  }

  const result = await plugin.runOnce(ctx, plugin.resolveConfig({}), {
    info() {},
    warn() {},
    debug() {},
  })

  assert.ok(result, 'a scan must run against services reached through get()')
  assert.equal(result.scanned, 0)
})
