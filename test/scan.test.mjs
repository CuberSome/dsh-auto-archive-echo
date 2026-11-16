import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { DEFAULTS, resolveConfig } from '../lib/config.js'
import { describeSkips, isExcluded, selectCandidates } from '../lib/scan.js'

const HOUR = 36e5
const NOW = 1_800_000_000_000

/** Resolved defaults with a couple of knobs tightened for readable tests. */
function cfg(overrides = {}) {
  return resolveConfig({ idleHours: 72, minSessionAgeHours: 24, ...overrides })
}

function emptyState(overrides = {}) {
  return {
    archivedIds: new Set(),
    pinnedIds: new Set(),
    cooldowns: new Map(),
    ...overrides,
  }
}

function session(id, { idleHours = 100, ageHours = 200, ...rest } = {}) {
  return {
    id,
    createdAt: NOW - ageHours * HOUR,
    lastActiveAt: NOW - idleHours * HOUR,
    ...rest,
  }
}

describe('resolveConfig', () => {
  it('applies defaults', () => {
    const resolved = resolveConfig()
    assert.equal(resolved.enabled, DEFAULTS.enabled)
    assert.equal(resolved.idleHours, 72)
    assert.equal(resolved.dryRun, false)
    assert.deepEqual(resolved.excludeCwds, [])
  })

  it('precomputes millisecond thresholds', () => {
    const resolved = resolveConfig({ idleHours: 2, minSessionAgeHours: 1, rearchiveCooldownHours: 3 })
    assert.equal(resolved.idleMs, 2 * HOUR)
    assert.equal(resolved.minAgeMs, 1 * HOUR)
    assert.equal(resolved.cooldownMs, 3 * HOUR)
  })

  it('rejects unknown keys instead of ignoring them', () => {
    assert.throws(() => resolveConfig({ idleHour: 5 }), /unknown config key "idleHour"/)
  })

  it('rejects wrong types', () => {
    assert.throws(() => resolveConfig({ idleHours: '72' }), /must be a finite number/)
    assert.throws(() => resolveConfig({ dryRun: 1 }), /must be a boolean/)
    assert.throws(() => resolveConfig({ excludeCwds: 'C:/tmp' }), /array of strings/)
  })

  it('rejects out-of-range and non-integer values', () => {
    assert.throws(() => resolveConfig({ idleHours: 0 }), /within \[/)
    assert.throws(() => resolveConfig({ maxArchivesPerRun: 1.5 }), /must be an integer/)
  })

  it('rejects an out-of-range check interval', () => {
    assert.throws(() => resolveConfig({ checkIntervalMinutes: 0 }), /within \[/)
  })

  it('allows minSessionAgeHours above idleHours as a protection window', () => {
    const resolved = resolveConfig({ idleHours: 2, minSessionAgeHours: 24 })
    assert.equal(resolved.idleMs, 2 * HOUR)
    assert.equal(resolved.minAgeMs, 24 * HOUR)
  })

  it('returns a frozen detached object', () => {
    const raw = { excludeCwds: ['C:/tmp'] }
    const resolved = resolveConfig(raw)
    assert.ok(Object.isFrozen(resolved))
    assert.ok(Object.isFrozen(resolved.excludeCwds))
    raw.excludeCwds.push('C:/other')
    assert.deepEqual([...resolved.excludeCwds], ['C:/tmp'])
  })
})

describe('selectCandidates', () => {
  it('selects a session that is idle past the threshold and old enough', () => {
    const { candidates, eligible } = selectCandidates([session('a')], emptyState(), cfg(), NOW)
    assert.equal(eligible, 1)
    assert.deepEqual(candidates.map(c => c.id), ['a'])
  })

  it('skips a session that is still active', () => {
    const result = selectCandidates([session('a', { idleHours: 1 })], emptyState(), cfg(), NOW)
    assert.equal(result.candidates.length, 0)
    assert.equal(result.skipped.notIdle, 1)
  })

  it('skips a session younger than minSessionAgeHours even when idle', () => {
    // idle 1.5h > idleHours(1) so the idle gate passes; age 2h < minAge(10h).
    const entry = { id: 'a', createdAt: NOW - 2 * HOUR, lastActiveAt: NOW - 1.5 * HOUR }
    const result = selectCandidates([entry], emptyState(), cfg({ idleHours: 1, minSessionAgeHours: 10 }), NOW)
    assert.equal(result.candidates.length, 0)
    assert.equal(result.skipped.tooYoung, 1)
  })

  it('skips already-archived sessions', () => {
    const result = selectCandidates([session('a')], emptyState({ archivedIds: new Set(['a']) }), cfg(), NOW)
    assert.equal(result.candidates.length, 0)
    assert.equal(result.skipped.alreadyArchived, 1)
  })

  it('honours skipPinned', () => {
    const pinned = emptyState({ pinnedIds: new Set(['a']) })
    assert.equal(selectCandidates([session('a')], pinned, cfg(), NOW).skipped.pinned, 1)
    const lenient = cfg({ skipPinned: false })
    assert.equal(selectCandidates([session('a')], pinned, lenient, NOW).candidates.length, 1)
  })

  it('honours skipSubagentSessions', () => {
    const child = session('a', { origin: 'subagent' })
    assert.equal(selectCandidates([child], emptyState(), cfg(), NOW).skipped.subagent, 1)
    const lenient = cfg({ skipSubagentSessions: false })
    assert.equal(selectCandidates([child], emptyState(), lenient, NOW).candidates.length, 1)
  })

  it('skips a session still inside its re-archive cooldown', () => {
    const state = emptyState({ cooldowns: new Map([['a', NOW - 1 * HOUR]]) })
    const result = selectCandidates([session('a')], state, cfg({ rearchiveCooldownHours: 48 }), NOW)
    assert.equal(result.candidates.length, 0)
    assert.equal(result.skipped.cooldown, 1)
  })

  it('archives again once the cooldown has elapsed', () => {
    const state = emptyState({ cooldowns: new Map([['a', NOW - 49 * HOUR]]) })
    const result = selectCandidates([session('a')], state, cfg({ rearchiveCooldownHours: 48 }), NOW)
    assert.deepEqual(result.candidates.map(c => c.id), ['a'])
  })

  it('orders candidates by least-recently-active first', () => {
    const entries = [
      session('recent', { idleHours: 80 }),
      session('ancient', { idleHours: 900 }),
      session('middle', { idleHours: 100 }),
    ]
    const { candidates } = selectCandidates(entries, emptyState(), cfg(), NOW)
    assert.deepEqual(candidates.map(c => c.id), ['ancient', 'middle', 'recent'])
  })

  it('caps the pass at maxArchivesPerRun and counts the remainder', () => {
    const entries = Array.from({ length: 5 }, (_, index) => session(`s${index}`, { idleHours: 100 + index }))
    const result = selectCandidates(entries, emptyState(), cfg({ maxArchivesPerRun: 2 }), NOW)
    assert.equal(result.candidates.length, 2)
    assert.equal(result.eligible, 5)
    assert.equal(result.skipped.overLimit, 3)
  })

  it('treats maxArchivesPerRun=0 as no ceiling', () => {
    const entries = Array.from({ length: 4 }, (_, index) => session(`s${index}`, { idleHours: 100 + index }))
    const result = selectCandidates(entries, emptyState(), cfg({ maxArchivesPerRun: 0 }), NOW)
    assert.equal(result.candidates.length, 4)
    assert.equal(result.skipped.overLimit, 0)
  })

  it('excludes sessions under an excluded working directory', () => {
    const entries = [
      session('keep', { cwd: 'D:/work/app' }),
      session('drop', { cwd: 'D:/scratch/tmp' }),
    ]
    const result = selectCandidates(entries, emptyState(), cfg({ excludeCwds: ['D:/scratch'] }), NOW)
    assert.deepEqual(result.candidates.map(c => c.id), ['keep'])
    assert.equal(result.skipped.excludedCwd, 1)
  })

  it('reports each session under exactly one reason', () => {
    const entries = [
      session('pinned-young', { idleHours: 0, ageHours: 1 }),
      session('archived', {}),
    ]
    const state = emptyState({ pinnedIds: new Set(['pinned-young']), archivedIds: new Set(['archived']) })
    const result = selectCandidates(entries, state, cfg(), NOW)
    const total = Object.values(result.skipped).reduce((sum, value) => sum + value, 0)
    assert.equal(total, 2)
  })
})

describe('isExcluded', () => {
  it('matches exact directories and their descendants', () => {
    assert.equal(isExcluded('D:/scratch', ['D:/scratch']), true)
    assert.equal(isExcluded('D:/scratch/tmp', ['D:/scratch']), true)
    assert.equal(isExcluded('D:/scratch/tmp', ['D:/scratch/']), true)
  })

  it('does not match a sibling with a shared prefix', () => {
    assert.equal(isExcluded('D:/workshop', ['D:/work']), false)
  })

  it('normalizes Windows separators and case-sensitive tails', () => {
    assert.equal(isExcluded('D:\\work\\app', ['D:/work']), true)
  })

  it('ignores empty prefixes', () => {
    assert.equal(isExcluded('D:/work', ['']), false)
  })
})

describe('describeSkips', () => {
  it('omits zero counters', () => {
    const text = describeSkips({
      alreadyArchived: 0,
      pinned: 3,
      subagent: 0,
      tooYoung: 0,
      excludedCwd: 0,
      notIdle: 812,
      cooldown: 0,
      overLimit: 0,
    })
    assert.equal(text, 'pinned=3, notIdle=812')
  })

  it('says none when nothing was skipped', () => {
    assert.equal(
      describeSkips({
        alreadyArchived: 0,
        pinned: 0,
        subagent: 0,
        tooYoung: 0,
        excludedCwd: 0,
        notIdle: 0,
        cooldown: 0,
        overLimit: 0,
      }),
      'none',
    )
  })
})
