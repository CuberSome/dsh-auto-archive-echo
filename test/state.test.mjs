import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { loadState, pruneCooldowns, resolveDshHome, saveState, stateFilePath } from '../lib/state.js'

const HOUR = 36e5
let dir

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-archive-echo-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('loadState', () => {
  it('returns an empty state when the file does not exist', () => {
    const state = loadState(path.join(dir, 'missing.json'))
    assert.deepEqual(state.sessions, {})
    assert.equal(state.version, 1)
  })

  it('returns an empty state for malformed JSON', () => {
    const file = path.join(dir, 'bad.json')
    fs.writeFileSync(file, '{not json', 'utf8')
    assert.deepEqual(loadState(file).sessions, {})
  })

  it('drops non-numeric entries instead of failing wholesale', () => {
    const file = path.join(dir, 'mixed.json')
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { a: 111, b: 'x', c: null } }), 'utf8')
    assert.deepEqual(loadState(file).sessions, { a: 111 })
  })
})

describe('saveState', () => {
  it('round-trips through loadState and creates the directory', () => {
    const file = path.join(dir, 'nested', 'deep', 'state.json')
    assert.equal(saveState({ sessions: { a: 123 } }, file), true)
    assert.deepEqual(loadState(file).sessions, { a: 123 })
  })

  it('leaves no temp file behind', () => {
    const file = path.join(dir, 'state.json')
    saveState({ sessions: {} }, file)
    const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  })

  it('reports failure instead of throwing when the target is unwritable', () => {
    // A directory where the file should be makes the rename/write fail.
    const file = path.join(dir, 'as-dir', 'state.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.mkdirSync(file)
    assert.equal(saveState({ sessions: {} }, file), false)
  })
})

describe('pruneCooldowns', () => {
  it('drops entries older than the cooldown window and keeps the rest', () => {
    const now = 1_800_000_000_000
    const state = { sessions: { fresh: now - 1 * HOUR, stale: now - 100 * HOUR } }
    assert.equal(pruneCooldowns(state, now, 48 * HOUR), 1)
    assert.deepEqual(Object.keys(state.sessions), ['fresh'])
  })

  it('drops corrupted timestamps', () => {
    const now = 1_800_000_000_000
    const state = { sessions: { broken: Number.NaN } }
    assert.equal(pruneCooldowns(state, now, 48 * HOUR), 1)
  })
})

describe('paths', () => {
  it('honours DSH_HOME and falls back to ~/.dsh', () => {
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = dir
      assert.equal(resolveDshHome(), dir)
      assert.equal(stateFilePath(), path.join(dir, 'storages', 'auto-archive-echo', 'state.json'))
      delete process.env.DSH_HOME
      assert.equal(resolveDshHome(), path.join(os.homedir(), '.dsh'))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})
