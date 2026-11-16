#!/usr/bin/env node
/**
 * `dsh-auto-archive-echo` command-line preview.
 *
 * The in-harness plugin is the real archiver: only the host knows which
 * sessions are pinned, delegated, or currently archived. This CLI answers the
 * question you ask *before* turning that on — "how many of my sessions are
 * actually idle, and for how long?" — by reading the on-disk session artifacts
 * directly. It never modifies, moves, or deletes anything.
 *
 * Usage:
 *   dsh-auto-archive-echo                      # preview with the default 72h threshold
 *   dsh-auto-archive-echo --idle-hours 24       # try another threshold
 *   dsh-auto-archive-echo --top 20 --json       # machine-readable output
 *
 * @module dsh-auto-archive-echo/cli
 */

import fs from 'node:fs'
import path from 'node:path'

import { DEFAULTS } from './config.js'
import { resolveDshHome } from './state.js'

const HOUR = 36e5

const USAGE = `dsh-auto-archive-echo — preview how many stored sessions are idle

Usage: dsh-auto-archive-echo [options]

Options:
  --idle-hours <n>   idle threshold in hours (default ${DEFAULTS.idleHours})
  --top <n>          how many oldest sessions to list (default 10)
  --json             print JSON instead of a table
  --dsh-home <path>  override DSH_HOME (default ${resolveDshHome()})
  -h, --help         show this help

This command only reads session metadata. Archiving itself happens inside the
harness (see the plugin README).`

function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log(USAGE)
    return 0
  }

  const root = path.join(options.dshHome, 'sessions')
  if (!fs.existsSync(root)) {
    console.error(`no session storage at ${root}`)
    return 1
  }

  const now = Date.now()
  const sessions = collect(root, now)

  if (sessions.length === 0) {
    console.log(`no session artifacts found under ${root}`)
    return 0
  }

  const idleMs = options.idleHours * HOUR
  const idle = sessions.filter(session => now - session.lastActiveAt >= idleMs)
  const bytes = sessions.reduce((sum, session) => sum + session.size, 0)

  if (options.json) {
    console.log(JSON.stringify({
      root,
      scanned: sessions.length,
      idleHours: options.idleHours,
      idle: idle.length,
      totalBytes: bytes,
      oldest: idle.slice(0, options.top),
    }, null, 2))
    return 0
  }

  console.log(`session storage : ${root}`)
  console.log(`artifacts       : ${sessions.length} (${formatBytes(bytes)} on disk)`)
  console.log(`idle over ${options.idleHours}h : ${idle.length} (${percent(idle.length, sessions.length)})`)
  console.log('')

  if (idle.length === 0) {
    console.log(`nothing has been idle for ${options.idleHours}h — a lower --idle-hours would show more.`)
    return 0
  }

  console.log(`oldest ${Math.min(options.top, idle.length)} idle sessions:`)
  console.log('')

  const rows = idle.slice(0, options.top).map((session) => {
    const age = Math.round((now - session.lastActiveAt) / HOUR)
    return [String(age), formatBytes(session.size), clip(session.workspace, 26), session.shortId]
  })
  const header = ['idle(h)', 'size', 'workspace', 'session']
  printTable([header, ...rows])

  console.log('')
  console.log('Note: this preview cannot see pin state, subagent lineage or the current')
  console.log('archive set — the in-harness plugin skips those. Expect it to archive')
  console.log('slightly fewer sessions than shown here.')
  return 0
}

/**
 * Walk the session storage tree and describe every session artifact.
 *
 * @param {string} root - session storage root.
 * @param {number} now - current time (unix ms).
 * @returns {Array<{ name: string, workspace: string, lastActiveAt: number, size: number }>}
 */
function collect(root, now) {
  const found = []
  const workspaces = safeReadDir(root)

  for (const workspaceEntry of workspaces) {
    if (!workspaceEntry.isDirectory()) continue
    const workspacePath = path.join(root, workspaceEntry.name)
    for (const sessionEntry of safeReadDir(workspacePath)) {
      if (!sessionEntry.isDirectory()) continue
      const sessionDir = path.join(workspacePath, sessionEntry.name)
      for (const file of safeReadDir(sessionDir)) {
        if (!file.isFile() || !file.name.startsWith('session')) continue
        const filePath = path.join(sessionDir, file.name)
        let stats
        try {
          stats = fs.statSync(filePath)
        } catch {
          continue
        }
        found.push({
          name: `${sessionEntry.name}/${file.name}`,
          shortId: shortenSessionDir(sessionEntry.name),
          workspace: degrade(workspaceEntry.name),
          lastActiveAt: stats.mtimeMs > 0 ? stats.mtimeMs : now,
          size: stats.size,
        })
      }
    }
  }

  found.sort((left, right) => left.lastActiveAt - right.lastActiveAt)
  return found
}

function safeReadDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** `--D-workspace-C--` style slugs are not user friendly; keep them short. */
function degrade(slug) {
  const inner = slug.replace(/^-+|-+$/g, '').replace(/-+/g, '-')
  return inner.length > 0 ? inner : slug
}

/** `session-<uuid>` becomes the first uuid segment, which is enough to look one up. */
function shortenSessionDir(name) {
  const match = /([0-9a-f]{8})-[0-9a-f]{4}/i.exec(name)
  if (match !== null) return match[1]
  return clip(name, 18)
}

function clip(text, limit) {
  const chars = Array.from(text)
  if (chars.length <= limit) return text
  return `${chars.slice(0, limit - 1).join('')}…`
}

function parseArgs(argv) {
  const options = {
    idleHours: DEFAULTS.idleHours,
    top: 10,
    json: false,
    help: false,
    dshHome: resolveDshHome(),
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--json':
        options.json = true
        break
      case '--idle-hours':
        options.idleHours = positive(argv[++index], '--idle-hours')
        break
      case '--top':
        options.top = positive(argv[++index], '--top')
        break
      case '--dsh-home':
        options.dshHome = String(argv[++index] ?? '')
        if (options.dshHome.length === 0) throw new Error('--dsh-home needs a path')
        break
      default:
        throw new Error(`unknown argument "${arg}" (try --help)`)
    }
  }

  return options
}

function positive(value, flag) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${flag} needs a positive number, got "${value}"`)
  }
  return parsed
}

function printTable(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => displayWidth(row[column]))))
  for (const [index, row] of rows.entries()) {
    const cells = row.map((cell, column) => pad(cell, widths[column]))
    console.log(`  ${cells.join('  ')}`)
    if (index === 0) console.log(`  ${widths.map(width => '-'.repeat(width)).join('  ')}`)
  }
}

function pad(text, width) {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)))
}

/** Count CJK characters as two columns so the table stays aligned. */
function displayWidth(text) {
  let width = 0
  for (const char of text) {
    width += char.charCodeAt(0) > 0x2e80 ? 2 : 1
  }
  return width
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function percent(part, total) {
  if (total === 0) return '0%'
  return `${Math.round((part / total) * 100)}%`
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`dsh-auto-archive-echo: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 2
}
