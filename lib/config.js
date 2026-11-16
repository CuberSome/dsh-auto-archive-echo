/**
 * Configuration defaults, validation and resolution for dsh-auto-archive-echo.
 *
 * The plugin intentionally has zero runtime dependencies: no cordis import, no
 * schema library. Configuration is validated by hand so a typo in a profile
 * patch fails loudly at load time instead of silently archiving sessions with
 * an unintended threshold.
 *
 * @module dsh-auto-archive-echo/config
 */

/** Every configuration key understood by the plugin. */
export const CONFIG_KEYS = Object.freeze([
  'enabled',
  'idleHours',
  'checkIntervalMinutes',
  'startupDelaySeconds',
  'minSessionAgeHours',
  'rearchiveCooldownHours',
  'skipPinned',
  'skipSubagentSessions',
  'dryRun',
  'maxArchivesPerRun',
  'excludeCwds',
  'logEachArchive',
]);

/** Default configuration. Chosen to be safe by default: a session must sit
 * untouched for three days before it is archived, and even then the plugin
 * never touches pinned, subagent, active or freshly-archived sessions. */
export const DEFAULTS = Object.freeze({
  enabled: true,
  idleHours: 72,
  checkIntervalMinutes: 30,
  startupDelaySeconds: 90,
  minSessionAgeHours: 24,
  rearchiveCooldownHours: 48,
  skipPinned: true,
  skipSubagentSessions: true,
  dryRun: false,
  /** 0 means no ceiling. See `selectCandidates`. */
  maxArchivesPerRun: 100,
  excludeCwds: Object.freeze([]),
  logEachArchive: false,
});

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * Resolve a raw plugin configuration into a fully validated, detached object.
 *
 * @param {Record<string, unknown>} [config] - raw configuration from the profile patch.
 * @returns {Readonly<Record<string, unknown>>} resolved configuration.
 * @throws {Error} on an unknown key or an out-of-range value.
 */
export function resolveConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('dsh-auto-archive-echo: config must be an object')
  }

  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.includes(key)) {
      throw new Error(
        `dsh-auto-archive-echo: unknown config key "${key}" (allowed: ${CONFIG_KEYS.join(', ')})`,
      )
    }
  }

  // Fields declared `.volatile()` in the Config schema — the ones the settings
  // page edits live — arrive wrapped by the schema runtime so an edit can be
  // observed without remounting the plugin. Unwrap them before validating.
  config = unwrapVolatile(config)

  const resolved = {
    enabled: booleanOf('enabled', config.enabled, DEFAULTS.enabled),
    idleHours: numberOf('idleHours', config.idleHours, DEFAULTS.idleHours, { min: 0.01, max: 24 * 365 }),
    checkIntervalMinutes: numberOf('checkIntervalMinutes', config.checkIntervalMinutes, DEFAULTS.checkIntervalMinutes, { min: 1, max: 24 * 60 }),
    startupDelaySeconds: numberOf('startupDelaySeconds', config.startupDelaySeconds, DEFAULTS.startupDelaySeconds, { min: 0, max: 24 * 60 * 60 }),
    minSessionAgeHours: numberOf('minSessionAgeHours', config.minSessionAgeHours, DEFAULTS.minSessionAgeHours, { min: 0, max: 24 * 365 }),
    rearchiveCooldownHours: numberOf('rearchiveCooldownHours', config.rearchiveCooldownHours, DEFAULTS.rearchiveCooldownHours, { min: 0, max: 24 * 365 }),
    skipPinned: booleanOf('skipPinned', config.skipPinned, DEFAULTS.skipPinned),
    skipSubagentSessions: booleanOf('skipSubagentSessions', config.skipSubagentSessions, DEFAULTS.skipSubagentSessions),
    dryRun: booleanOf('dryRun', config.dryRun, DEFAULTS.dryRun),
    maxArchivesPerRun: numberOf('maxArchivesPerRun', config.maxArchivesPerRun, DEFAULTS.maxArchivesPerRun, { min: 0, max: 100000, integer: true }),
    excludeCwds: stringsOf('excludeCwds', config.excludeCwds, DEFAULTS.excludeCwds),
    logEachArchive: booleanOf('logEachArchive', config.logEachArchive, DEFAULTS.logEachArchive),
  }

  // No cross-field constraint: `minSessionAgeHours > idleHours` is a legitimate
  // and useful setup (a short idle window with a long protection period for
  // freshly created sessions). When it is smaller it is simply redundant,
  // because a session's age is always at least its idle time.
  return Object.freeze({
    ...resolved,
    excludeCwds: Object.freeze(resolved.excludeCwds),
    /** Precomputed thresholds so the scan loop does no arithmetic per session. */
    idleMs: resolved.idleHours * MS_PER_HOUR,
    minAgeMs: resolved.minSessionAgeHours * MS_PER_HOUR,
    cooldownMs: resolved.rearchiveCooldownHours * MS_PER_HOUR,
    intervalMs: resolved.checkIntervalMinutes * 60 * 1000,
    startupDelayMs: resolved.startupDelaySeconds * 1000,
  })
}

function booleanOf(name, value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new Error(`dsh-auto-archive-echo: ${name} must be a boolean, got ${describe(value)}`)
  }
  return value
}

function numberOf(name, value, fallback, { min, max, integer = false }) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`dsh-auto-archive-echo: ${name} must be a finite number, got ${describe(value)}`)
  }
  if (integer && !Number.isInteger(value)) {
    throw new Error(`dsh-auto-archive-echo: ${name} must be an integer, got ${value}`)
  }
  if (value < min || value > max) {
    throw new Error(`dsh-auto-archive-echo: ${name} must be within [${min}, ${max}], got ${value}`)
  }
  return value
}

function stringsOf(name, value, fallback) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error(`dsh-auto-archive-echo: ${name} must be an array of strings, got ${describe(value)}`)
  }
  return [...value]
}

function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Deep-copy a config object, unwrapping schema-volatile cells.
 *
 * A volatile cell is an object exposing `get()` plus at least one own symbol
 * (the schema runtime's write channel). Plain objects and arrays are copied
 * recursively so the caller cannot mutate the host's live config.
 *
 * @param {unknown} value - any config node.
 * @returns {any} the underlying plain value.
 */
export function unwrapVolatile(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(unwrapVolatile)
  if (typeof value.get === 'function' && Object.getOwnPropertySymbols(value).length > 0) {
    return unwrapVolatile(value.get())
  }
  const plain = {}
  for (const [key, child] of Object.entries(value)) plain[key] = unwrapVolatile(child)
  return plain
}
