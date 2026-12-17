# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Fixed

- **Manual trigger returned 403 on hosts that replaced `connection.requestRejection` with `connection.admit`**
  (DSH 0.2.3+). The fence only knew the old gate and failed closed when
  `requestRejection` was absent, so `GET /last` answered 403 and the settings
  page showed its "host side not responding / route not registered" banner even
  though the route was registered and scheduled scans kept running. The fence
  now falls back to `admit({ method, headers, socket, url })` and accepts a
  `{ peer }` answer while still rejecting `{ rejection: status }`.
- **Manual trigger still returned 403 on DSH 0.3.0-rc.3.** The host now
  authenticates registered routes itself and passes the admitted `peer` to the
  handler. The plugin called `connection.admit()` again, which resolves the
  associated `connection.authentication` service under the plugin context and
  trips Cordis's access guard because that service is not injected there; the
  fail-closed fence converted the exception into 403. The handler now accepts
  the host-admitted peer without repeating admission, and keeps the fallback
  fence for hosts that do not pass one.

## [0.2.1] — 2026-11-16
### Fixed

- **The settings panel rendered blank in 0.2.0.** The client half declared
  `inject: ['slots']` only and tried to guard the `configForms` read at runtime.
  That cannot work: a cordis client `Context` throws from the property getter
  itself (`cannot get property "configForms" without inject`), so the throw
  happens before any `try` around `forms.get()` can run. Both mount points
  crashed and the content area went empty while the sidebar entry stayed. The
  service is now declared in `inject` — which is what makes the guard reachable —
  and the property read itself sits inside the `try`.
- A test now pins this down by mounting the panel against a `configForms`
  getter that throws, asserting the page degrades to the offline notice instead
  of crashing the slot entry.

## [0.2.0] — 2026-11-16
### Added

- Browser half (`lib/client.js`) that registers the configuration page in two
  places: a **Settings → Auto Archive** section and the `plugins.bundle.config`
  slot on the plugin-market card. Both mount points drive the host's
  `configForms` client service, so validation and revision handling stay in the
  host.
- **Save / Undo** on the configuration page. Edits are staged locally and written
  as one batch, instead of firing a request per keystroke.
- **Scan now** button backed by `POST /auto-archive-echo/api/run`, a route fenced
  by the host's request-admission check. `GET /auto-archive-echo/api/last`
  reports the previous pass. The route is registered even when automatic scans
  are disabled, so a manual pass stays available.
- **Archive now** button on the same route with `{"dryRun": false}`, behind a
  confirmation. It overrides the saved `dryRun` for a single pass, so a user who
  keeps preview on can still clean up by hand without editing configuration. The
  run summary now carries `limit` so the page can explain how many candidates
  the per-run ceiling held back.
- Native `Config` schema whose fields are all declared `.volatile()`. It is the
  single source of truth the configuration page edits; the plugin keeps no
  second copy.
- **Candidate preview** in every run result: `preview` lists up to 20 sessions
  with idle hours and working directory, oldest first. The page renders it as a
  table so a wrong threshold is visible before it moves anything.
- Auditable logging. The scan summary now names its trigger
  (`scan (manual)` / `scan (schedule)` / `scan (event)`) and prints the effective
  thresholds, so the log alone shows whether a saved settings change took hold.
  A save also logs `configuration changed: … -> …` on the next pass. Rejected
  manual-trigger requests (cross-site, wrong method, unknown path, busy) are
  logged instead of answered silently, and a busy 409 is logged at `info`
  because a double click is not a failure.
- **Undo last archive** on the configuration page, backed by
  `POST /auto-archive-echo/api/undo`. A run result now carries `archivedIds`, and
  the route replays them through `workspaceRegistry.unarchiveSession()` while
  deleting their cooldown entries — without that, a restored session could not be
  archived again for the whole cooldown window, which is only half an undo. The
  button appears only when the previous pass actually archived something, and a
  failed restore of one session does not stop the rest.
- Field grouping on the settings page: **Basics / Safety / Advanced**. Twelve flat
  inputs became three sections with a one-line hint each.
- Number inputs validate against **the schema the host hands down** (`min` / `max`
  / `step` from `snapshot.schema`) instead of a copy baked into the page. Those two
  copies had already drifted — the page accepted `startupDelaySeconds` up to 3600
  while the schema allowed 86400. Out-of-range input is kept as typed, marked red,
  and never sent to the host.
- CI (`.github/workflows/ci.yml`): the test suite on Node 20 / 22 / 24 plus a
  `node --check` pass over every shipped file. `@deepseek-ai/schemastery` is
  installed explicitly there because it is a peer dependency the harness normally
  supplies.

### Fixed

- `inject` is now an empty array and every host service is read through `readService()`
  (`ctx.get()` plus a property fallback). The previous `inject = { optional: [...] }` was read by
  cordis as a **service name → intercept config** map, so it declared a service literally called
  `optional` and every real read still threw `cannot get property … without inject` — which is why
  scheduled scans kept failing while the settings page rendered perfectly. Declaring the services
  as required instead would have stopped the plugin mounting on a lean harness, hence the
  read-through approach.
- The manual-trigger routes are registered once `webServer` appears, instead of being skipped
  silently when the plugin mounts before the web server does. A skipped registration used to
  surface only as `Failed to execute 'json' on 'Response': Unexpected end of JSON input`, because
  the client called `response.json()` on an empty reply.
- `sessionPersistence` / `workspaceRegistry` being unavailable now logs a warning instead of
  debug text: a pass that scanned nothing used to look identical to a pass that found nothing idle.
- The settings page probes `GET /auto-archive-echo/api/last` on mount and shows a banner when the
  host half is not serving the route, so a stale host build is visible before a button is clicked.
- The manual-trigger fence **fails closed**. When the host exposes no `connection` service the
  route used to accept every request, which let a foreign page in the same browser trigger an
  archive pass with the user's ambient cookies. It now requires `sec-fetch-site` to be
  `same-origin` / `same-site` / `none`, or a matching `Origin`/`Host` pair, and refuses the rest.
- The browser half no longer declares `configForms` as a required injection; it reads the service
  at runtime. A harness without it used to drop the whole client half, so the settings entry
  disappeared with no explanation instead of showing a notice.

### Changed

- `resolveConfig()` unwraps schema-volatile cells before validating, because the
  host hands `apply()` the accessor objects the schema runtime produces for
  live-editable fields. Direct callers passing plain objects are unaffected.
- `@deepseek-ai/schemastery` is now a peer dependency, supplied by the host.
- `maxArchivesPerRun: 0` now means **no ceiling**, not "archive nothing". The old
  reading matched the code but not the user: a field labelled "max per run" reads
  as "0 = unlimited" to anyone filling it in, and 0 silently turning the plugin
  into a no-op is the worst possible surprise. Watch out if you relied on `0` to
  disable archiving — set `enabled: false` or `dryRun: true` instead.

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
