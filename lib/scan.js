/**
 * Pure candidate selection for dsh-auto-archive-echo.
 *
 * Nothing here performs I/O: the caller probes session file mtimes and the
 * registry state, then hands plain objects in. Keeping the policy pure makes
 * the archive rules testable without a running harness.
 *
 * @module dsh-auto-archive-echo/scan
 */

/**
 * @typedef {object} SessionEntry
 * @property {string} id - session id.
 * @property {number} createdAt - session creation time (unix ms).
 * @property {string} [cwd] - session working directory.
 * @property {string} [origin] - `'subagent'` for delegated child sessions.
 * @property {number} lastActiveAt - last observed activity time (unix ms).
 * @property {string} [source] - where `lastActiveAt` came from (`mtime` or `createdAt`).
 */

/**
 * @typedef {object} ArchiveState
 * @property {Set<string>} archivedIds - sessions currently in the archive set.
 * @property {Set<string>} pinnedIds - sessions currently pinned.
 * @property {Map<string, number>} cooldowns - session id to last auto-archive-echo time.
 */

/**
 * @typedef {object} SkipTally
 * @property {number} alreadyArchived
 * @property {number} pinned
 * @property {number} subagent
 * @property {number} tooYoung
 * @property {number} excludedCwd
 * @property {number} notIdle
 * @property {number} cooldown
 * @property {number} overLimit
 */

export const ZERO_TALLY = Object.freeze({
  alreadyArchived: 0,
  pinned: 0,
  subagent: 0,
  tooYoung: 0,
  excludedCwd: 0,
  notIdle: 0,
  cooldown: 0,
  overLimit: 0,
})

/**
 * Decide which sessions are due for archiving.
 *
 * Order of rejection is deliberate and stable: cheap identity checks first,
 * then time-based ones, so a session that is pinned *and* young is reported
 * once as `pinned`.
 *
 * @param {readonly SessionEntry[]} entries - every stored session.
 * @param {ArchiveState} state - current registry plus cooldown state.
 * @param {object} cfg - resolved configuration (see `resolveConfig`).
 * @param {number} now - current time (unix ms).
 * @returns {{ candidates: SessionEntry[], skipped: SkipTally, eligible: number }}
 *   `candidates` is oldest-activity-first and capped by `maxArchivesPerRun` (0 = uncapped).
 */
export function selectCandidates(entries, state, cfg, now) {
  const skipped = { ...ZERO_TALLY }
  const due = []

  for (const entry of entries) {
    if (state.archivedIds.has(entry.id)) {
      skipped.alreadyArchived += 1
      continue
    }
    if (cfg.skipPinned && state.pinnedIds.has(entry.id)) {
      skipped.pinned += 1
      continue
    }
    if (cfg.skipSubagentSessions && entry.origin === 'subagent') {
      skipped.subagent += 1
      continue
    }
    if (cfg.excludeCwds.length > 0 && entry.cwd !== undefined && isExcluded(entry.cwd, cfg.excludeCwds)) {
      skipped.excludedCwd += 1
      continue
    }
    if (now - entry.createdAt < cfg.minAgeMs) {
      skipped.tooYoung += 1
      continue
    }
    if (now - entry.lastActiveAt < cfg.idleMs) {
      skipped.notIdle += 1
      continue
    }
    const lastAutoArchivedAt = state.cooldowns.get(entry.id)
    if (lastAutoArchivedAt !== undefined && now - lastAutoArchivedAt < cfg.cooldownMs) {
      skipped.cooldown += 1
      continue
    }
    due.push(entry)
  }

  due.sort((left, right) => left.lastActiveAt - right.lastActiveAt || left.id.localeCompare(right.id))

  const limit = cfg.maxArchivesPerRun
  // 0 (or anything below it) means "no ceiling". A ceiling of 0 reading as "archive nothing" was
  // the single most surprising thing about this plugin: the value people reach for when they want
  // everything cleared did the exact opposite. `dryRun` is the safety rail for a first run, not
  // this number.
  const candidates = limit > 0 ? due.slice(0, limit) : due
  skipped.overLimit = due.length - candidates.length

  return { candidates, skipped, eligible: due.length }
}

/**
 * Whether a working directory falls under one of the excluded prefixes.
 * Comparison is path-segment aware so `/work` never excludes `/workshop`.
 *
 * @param {string} cwd - session working directory.
 * @param {readonly string[]} prefixes - excluded prefixes.
 * @returns {boolean}
 */
export function isExcluded(cwd, prefixes) {
  const normalized = normalizePath(cwd)
  for (const prefix of prefixes) {
    const normalizedPrefix = normalizePath(prefix)
    if (normalizedPrefix.length === 0) continue
    if (normalized === normalizedPrefix) return true
    if (normalized.startsWith(normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`)) return true
  }
  return false
}

function normalizePath(value) {
  const unified = String(value).replace(/\\/g, '/')
  return unified.length > 1 ? unified.replace(/\/+$/, '') : unified
}

/**
 * Human-readable one-line summary of a skip tally, omitting zero counts.
 *
 * @param {SkipTally} skipped - tally from {@link selectCandidates}.
 * @returns {string} e.g. `pinned=3, notIdle=812`.
 */
export function describeSkips(skipped) {
  const parts = []
  for (const [key, value] of Object.entries(skipped)) {
    if (value > 0) parts.push(`${key}=${value}`)
  }
  return parts.length === 0 ? 'none' : parts.join(', ')
}
