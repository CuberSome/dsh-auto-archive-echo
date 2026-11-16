/**
 * Contract between the settings schema and the scan loop.
 *
 * The host hands `apply()` the values the settings page wrote, wrapped by the
 * schema runtime because the fields are `.volatile()`. These tests pin both
 * halves of that contract: the schema must expose every field as volatile (or
 * the native settings page silently shows nothing), and the validator must see
 * through the wrapper (or every scan fails validation the moment a user edits a
 * field).
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, resolveConfig, unwrapVolatile } from '../lib/index.js'
import { CONFIG_KEYS, DEFAULTS } from '../lib/config.js'

const HOUR_MS = 60 * 60 * 1000

test('exposes a Config schema with one volatile field per config key', () => {
  assert.ok(Config, 'Config must be exported for the host loader')
  const json = Config.toJSON()
  const nodes = json.refs ?? {}

  const root = nodes[String(json.uid)]
  assert.equal(root.type, 'object')

  assert.deepEqual(Object.keys(root.dict).sort(), [...CONFIG_KEYS].sort())

  for (const [key, ref] of Object.entries(root.dict)) {
    const node = nodes[String(ref)]
    assert.equal(node.meta.volatile, true, `${key} must be volatile to appear in the settings page`)
  }
})

test('declares the same defaults as the hand-written validator', () => {
  const resolved = Config({})
  for (const key of CONFIG_KEYS) {
    assert.deepEqual(unwrapVolatile(resolved[key]), DEFAULTS[key], `default mismatch for ${key}`)
  }
})

test('rejects an out-of-range value at the schema boundary', () => {
  assert.throws(() => Config({ idleHours: 0 }), /idleHours/)
  assert.throws(() => Config({ checkIntervalMinutes: 0 }), /checkIntervalMinutes/)
  assert.throws(() => Config({ maxArchivesPerRun: -1 }), /maxArchivesPerRun/)
})

test('reads values through the volatile wrapper', () => {
  const raw = Config({ idleHours: 48, dryRun: true, maxArchivesPerRun: 5 })
  assert.equal(typeof raw.idleHours, 'object', 'a volatile cell is an accessor object')

  const cfg = resolveConfig(raw)
  assert.equal(cfg.idleHours, 48)
  assert.equal(cfg.dryRun, true)
  assert.equal(cfg.maxArchivesPerRun, 5)
  assert.equal(cfg.idleMs, 48 * HOUR_MS)
})

test('keeps a volatile array field usable as an array', () => {
  const cfg = resolveConfig(Config({ excludeCwds: ['D:/work', 'C:/scratch'] }))
  assert.deepEqual(cfg.excludeCwds, ['D:/work', 'C:/scratch'])
  assert.ok(Object.isFrozen(cfg.excludeCwds))
})

test('unwrapVolatile leaves plain data untouched and copies it', () => {
  const input = { a: 1, b: ['x'], c: { d: false } }
  const output = unwrapVolatile(input)
  assert.deepEqual(output, input)
  assert.notEqual(output, input, 'the result must be a copy, not the host live object')
  assert.notEqual(output.b, input.b)
  assert.notEqual(output.c, input.c)
})

test('unwrapVolatile follows a get()-backed cell', () => {
  const cell = { get: () => 7, [Symbol('cosmokit.volatile.write')]: () => {} }
  assert.equal(unwrapVolatile(cell), 7)
  assert.deepEqual(unwrapVolatile({ nested: cell }), { nested: 7 })
  assert.deepEqual(unwrapVolatile([cell, cell]), [7, 7])
})
