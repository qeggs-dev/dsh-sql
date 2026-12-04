/**
 * Bundle-row config normalization.
 *
 * No `Config` schema is declared, so this module is the only validation layer.
 * It never throws on a malformed row: invalid pieces are dropped and reported
 * through `issues`, which the `sqlite_status` tool surfaces, so a typo in
 * `cordis.patch.yml` is visible instead of silently changing behavior.
 *
 * @module @qeggs-dev/dsh-sqlite/lib/config
 */

/** Default database file, relative to the sandbox workspace root. */
export const DEFAULT_DATABASE_PATH = 'sqlite/agent.db'

/** Values used when the row omits a field. */
export const DEFAULTS = {
  maxRows: 200,
  maxBytes: 256 * 1024,
  maxTables: 40,
  busyTimeoutMs: 5000,
  createIfMissing: true,
  readOnly: false,
  allowOutsideWorkspace: false,
}

/** Read a positive integer, or `undefined` when the value is not usable. */
function positiveInteger(value, minimum = 1) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : undefined
}

/** Read an optional boolean with a fallback. */
function booleanOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Normalize one database entry.
 *
 * Accepted forms:
 * - `'relative/or/absolute.db'`
 * - `{ path: '...', readOnly?: boolean }`
 *
 * @param {unknown} value - raw entry.
 * @param {boolean} inheritedReadOnly - top-level `readOnly`.
 * @returns {{ path: string, readOnly: boolean, issue?: string } | undefined}
 */
function normalizeEntry(value, inheritedReadOnly) {
  if (typeof value === 'string') {
    const path = value.trim()
    if (path === '') return undefined
    return { path, readOnly: inheritedReadOnly }
  }
  if (value !== null && typeof value === 'object') {
    const path = typeof value.path === 'string' ? value.path.trim() : ''
    if (path === '') return undefined
    return { path, readOnly: booleanOr(value.readOnly, inheritedReadOnly) }
  }
  return undefined
}

/**
 * Normalize the `databases` map, falling back to one default database.
 *
 * @param {unknown} raw - the row's `databases` value.
 * @param {boolean} inheritedReadOnly - top-level `readOnly`.
 * @param {string[]} issues - collected diagnostics.
 * @returns {Map<string, { path: string, readOnly: boolean }>}
 */
function normalizeDatabases(raw, inheritedReadOnly, issues) {
  const databases = new Map()
  if (raw === undefined || raw === null) {
    databases.set('main', { path: DEFAULT_DATABASE_PATH, readOnly: inheritedReadOnly })
    return databases
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    issues.push(
      '`databases` must be an object (name → path or { path, readOnly }); using the default database.',
    )
    databases.set('main', { path: DEFAULT_DATABASE_PATH, readOnly: inheritedReadOnly })
    return databases
  }
  for (const [rawName, rawEntry] of Object.entries(raw)) {
    const name = rawName.trim()
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      issues.push(`Database name "${rawName}" may only contain letters, digits, "_" and "-"; ignored.`)
      continue
    }
    const entry = normalizeEntry(rawEntry, inheritedReadOnly)
    if (entry === undefined) {
      issues.push(`Database "${name}" has no usable path; ignored.`)
      continue
    }
    databases.set(name, entry)
  }
  if (databases.size === 0) {
    issues.push('`databases` has no usable entry; using the default database.')
    databases.set('main', { path: DEFAULT_DATABASE_PATH, readOnly: inheritedReadOnly })
  }
  return databases
}

/**
 * Build the effective plugin config from a raw row config.
 *
 * @param {object} [raw] - the row's `config` value.
 * @returns {{
 *   databases: Map<string, { path: string, readOnly: boolean }>,
 *   defaultDatabase: string,
 *   maxRows: number,
 *   maxBytes: number,
 *   maxTables: number,
 *   busyTimeoutMs: number,
 *   createIfMissing: boolean,
 *   allowOutsideWorkspace: boolean,
 *   issues: string[],
 * }}
 */
export function normalizeConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const issues = []
  if (raw !== null && typeof raw !== 'object') {
    issues.push('Plugin config must be an object; using defaults.')
  }
  const readOnly = booleanOr(source.readOnly, DEFAULTS.readOnly)
  const databases = normalizeDatabases(source.databases, readOnly, issues)

  let defaultDatabase =
    typeof source.defaultDatabase === 'string' && source.defaultDatabase.trim() !== ''
      ? source.defaultDatabase.trim()
      : 'main'
  if (!databases.has(defaultDatabase)) {
    const fallback = databases.keys().next().value
    issues.push(
      `defaultDatabase "${defaultDatabase}" is not defined in databases; using "${fallback}".`,
    )
    defaultDatabase = fallback
  }

  return {
    databases,
    defaultDatabase,
    maxRows: positiveInteger(source.maxRows) ?? DEFAULTS.maxRows,
    maxBytes: positiveInteger(source.maxBytes, 1024) ?? DEFAULTS.maxBytes,
    maxTables: positiveInteger(source.maxTables) ?? DEFAULTS.maxTables,
    busyTimeoutMs: positiveInteger(source.busyTimeoutMs, 0) ?? DEFAULTS.busyTimeoutMs,
    createIfMissing: booleanOr(source.createIfMissing, DEFAULTS.createIfMissing),
    allowOutsideWorkspace: booleanOr(source.allowOutsideWorkspace, DEFAULTS.allowOutsideWorkspace),
    readOnly,
    issues,
  }
}
