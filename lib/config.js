/**
 * Bundle-row config normalization.
 *
 * The plugin no longer keeps a list of databases: every connection is opened
 * explicitly through \`sql_lifespan_control\` and addressed by its instance id.
 * Only shared limits and the access file are configured here.
 *
 * @module @qeggs-dev/dsh-sql/lib/config
 */

/** Values used when the row omits a field. */
export const DEFAULTS = {
  maxRows: 200,
  maxBytes: 256 * 1024,
  maxTables: 40,
  maxFileRows: 100_000,
  busyTimeoutMs: 5000,
  connectTimeoutMs: 10_000,
  allowOutsideWorkspace: false,
  mysqlAllowPublicKeyRetrieval: false,
  mysqlSsl: false,
  mysqlSslRejectUnauthorized: true,
}

function positiveInteger(value, minimum = 1) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : undefined
}

function booleanOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * Build the effective plugin config.
 *
 * @param {object} [raw] - the row's config.
 * @returns {{
 *   maxRows: number,
 *   maxBytes: number,
 *   maxTables: number,
 *   maxFileRows: number,
 *   busyTimeoutMs: number,
 *   connectTimeoutMs: number,
 *   allowOutsideWorkspace: boolean,
 *   mysqlAllowPublicKeyRetrieval: boolean,
 *   mysqlSsl: boolean,
 *   mysqlSslRejectUnauthorized: boolean,
 *   issues: string[],
 * }}
 */
export function normalizeConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const issues = []
  if (raw !== null && typeof raw !== 'object') {
    issues.push('Plugin config must be an object; using defaults.')
  }
  return {
    maxRows: positiveInteger(source.maxRows) ?? DEFAULTS.maxRows,
    maxBytes: positiveInteger(source.maxBytes, 1024) ?? DEFAULTS.maxBytes,
    maxTables: positiveInteger(source.maxTables) ?? DEFAULTS.maxTables,
    maxFileRows: positiveInteger(source.maxFileRows) ?? DEFAULTS.maxFileRows,
    busyTimeoutMs: positiveInteger(source.busyTimeoutMs, 0) ?? DEFAULTS.busyTimeoutMs,
    connectTimeoutMs: positiveInteger(source.connectTimeoutMs, 1000) ?? DEFAULTS.connectTimeoutMs,
    allowOutsideWorkspace: booleanOr(source.allowOutsideWorkspace, DEFAULTS.allowOutsideWorkspace),
    mysqlAllowPublicKeyRetrieval: booleanOr(
      source.mysqlAllowPublicKeyRetrieval,
      DEFAULTS.mysqlAllowPublicKeyRetrieval,
    ),
    mysqlSsl: booleanOr(source.mysqlSsl, DEFAULTS.mysqlSsl),
    mysqlSslRejectUnauthorized: booleanOr(
      source.mysqlSslRejectUnauthorized,
      DEFAULTS.mysqlSslRejectUnauthorized,
    ),
    issues,
  }
}
