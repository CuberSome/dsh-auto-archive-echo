/**
 * Persisted auto-archive-echo state: the per-session re-archive cooldown table.
 *
 * The workspace registry already knows which sessions are archived right now,
 * but not *when* they were archived. Without a local record, a session the user
 * reopens and then leaves alone would be re-archived by the next scan, which is
 * exactly the behaviour that makes automatic archiving annoying. The cooldown
 * table fixes that and doubles as an audit trail.
 *
 * @module dsh-auto-archive-echo/state
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const STATE_VERSION = 1

/**
 * Resolve `$DSH_HOME`, matching how the host resolves it.
 *
 * @returns {string} absolute DSH home directory.
 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/**
 * Absolute path of the plugin state file.
 *
 * @returns {string} e.g. `C:\Users\me\.dsh\storages\auto-archive-echo\state.json`.
 */
export function stateFilePath() {
  return path.join(resolveDshHome(), 'storages', 'auto-archive-echo', 'state.json')
}

/**
 * Load the cooldown table. A missing or unreadable file yields an empty state:
 * losing the audit trail must never block archiving.
 *
 * @param {string} [file] - state file path override (tests).
 * @returns {{ version: number, sessions: Record<string, number> }}
 */
export function loadState(file = stateFilePath()) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyState()
    }
    const sessions = parsed.sessions
    if (sessions === null || typeof sessions !== 'object' || Array.isArray(sessions)) {
      return emptyState()
    }
    const clean = {}
    for (const [id, value] of Object.entries(sessions)) {
      if (typeof value === 'number' && Number.isFinite(value)) clean[id] = value
    }
    return { version: STATE_VERSION, sessions: clean }
  } catch {
    return emptyState()
  }
}

/**
 * Persist the cooldown table atomically (write-temp then rename).
 *
 * @param {{ version?: number, sessions: Record<string, number> }} state - state to write.
 * @param {string} [file] - state file path override (tests).
 * @returns {boolean} whether the write succeeded.
 */
export function saveState(state, file = stateFilePath()) {
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const payload = JSON.stringify(
      { version: STATE_VERSION, sessions: state.sessions },
      null,
      2,
    )
    fs.writeFileSync(tmp, payload, 'utf8')
    fs.renameSync(tmp, file)
    return true
  } catch {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* the temp file may never have been created */
    }
    return false
  }
}

/**
 * Drop cooldown entries older than the cooldown window so the table cannot grow
 * without bound across thousands of sessions.
 *
 * @param {{ sessions: Record<string, number> }} state - state to prune in place.
 * @param {number} now - current time (unix ms).
 * @param {number} cooldownMs - cooldown window in milliseconds.
 * @returns {number} how many entries were dropped.
 */
export function pruneCooldowns(state, now, cooldownMs) {
  let dropped = 0
  for (const [id, archivedAt] of Object.entries(state.sessions)) {
    if (!Number.isFinite(archivedAt) || now - archivedAt > cooldownMs) {
      delete state.sessions[id]
      dropped += 1
    }
  }
  return dropped
}

function emptyState() {
  return { version: STATE_VERSION, sessions: {} }
}
