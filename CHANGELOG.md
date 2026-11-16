# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-11-16

First release.

### Added

- Scheduled, idle-based session archiving through `ctx.workspaceRegistry.archiveSession()`,
  with no forced `stopActivity` — sessions with running work are skipped, never killed.
- Idle detection from the stored session artifact's `mtime`, falling back to the
  header creation time when an artifact is unreadable. DSH headers carry no
  update timestamp, so file mtime is the only cheap per-session activity source.
- Protections: pinned sessions, delegated (`origin: 'subagent'`) sessions,
  sessions younger than `minSessionAgeHours`, and a persisted
  `rearchiveCooldownHours` window that stops a reopened session from being
  archived again immediately.
- `dryRun` mode, `maxArchivesPerRun` cap, and an `excludeCwds` prefix denylist
  matched per path segment.
- Configuration validated at load time: unknown keys, wrong types and
  out-of-range values throw with the allowed keys and ranges.
- Cooldown table persisted atomically to
  `$DSH_HOME/storages/auto-archive-echo/state.json`.
- Read-only `dsh-auto-archive-echo` CLI that previews how many stored sessions are
  idle at a given threshold, with `--json` output.
- `ctx.emit('auto-archive-echo/run')` for a manual out-of-band pass.
- 52 unit and integration tests on `node:test` with no external dependency.
