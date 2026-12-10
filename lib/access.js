/**
 * Connection identity, the approval gate, the on-disk access whitelist and
 * database-password lookup.
 *
 * The whitelist is keyed by a hash of the normalized connection identity, so a
 * second open of the same driver + URL + user + database (or the same SQLite
 * file) needs no approval once \`sql_access\` persisted that hash.
 *
 * @module @qeggs-dev/dsh-sql/lib/access
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Canonical form of a MySQL/PostgreSQL base URL. */
export function canonicalBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('\`baseUrl\` is required for MySQL and PostgreSQL.')
  try {
    const url = new URL(text)
    url.hash = ''
    url.search = ''
    url.hostname = url.hostname.toLowerCase()
    return url.toString().replace(/\/+$/, '')
  } catch {
    return text.replace(/\/+$/, '').toLowerCase()
  }
}

/**
 * Normalize one connection request into its identity.
 *
 * @param {{ driver: string, file?: string, baseUrl?: string, username?: string, database?: string }} request
 * @returns {{ driver: string, target: string, identity: Record<string, string> }}
 */
export function describeIdentity({ driver, file, baseUrl, username, database }) {
  if (driver === 'sqlite') {
    const target = file
    const identityFile = process.platform === 'win32' ? String(target).toLowerCase() : String(target)
    return { driver, target, identity: { driver, file: identityFile } }
  }
  const canonical = canonicalBaseUrl(baseUrl)
  const identity = { driver, baseUrl: canonical, username: String(username ?? '') }
  if (driver === 'postgresql' && database) identity.database = String(database)
  return { driver, target: canonical, identity }
}

/** SHA-256 of the normalized identity. */
export function hashIdentity(identity) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

/** Default whitelist file location. */
export function defaultAccessFile() {
  const home = process.env.DSH_HOME
  return home
    ? join(home, 'plugin-data', 'dsh-sql', 'access.json')
    : join(homedir(), '.dsh', 'dsh-sql', 'access.json')
}

/**
 * Read/write the access whitelist.
 *
 * @param {string} file - absolute path of the JSON store.
 * @returns {{
 *   file: string,
 *   has(hash: string): boolean,
 *   get(hash: string): Record<string, unknown> | undefined,
 *   remember(entry: Record<string, unknown>): string,
 *   forget(hash: string): boolean,
 *   list(): Record<string, unknown>[],
 * }}
 */
export function createAccessStore(file) {
  function read() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object') {
        return { version: 1, entries: parsed.entries }
      }
    } catch {
      /* missing or malformed: start empty */
    }
    return { version: 1, entries: {} }
  }

  function write(data) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  }

  return {
    file,
    has: (hash) => Object.hasOwn(read().entries, hash),
    get: (hash) => read().entries[hash],
    remember(entry) {
      const data = read()
      data.entries[entry.hash] = entry
      write(data)
      return entry.hash
    },
    forget(hash) {
      const data = read()
      if (!Object.hasOwn(data.entries, hash)) return false
      delete data.entries[hash]
      write(data)
      return true
    },
    list: () => Object.values(read().entries),
  }
}

/**
 * Ask the person to approve opening one connection.
 *
 * @param {object} ctx - plugin context.
 * @param {object} exec - tool execution input.
 * @param {{ toolName: string, reason: string, en: string, zh: string }} card - card text.
 * @returns {Promise<void>} resolves only on an allowed-once decision.
 */
export async function requireApproval(ctx, exec, { toolName, reason, en, zh }) {
  const approval = ctx.get('approval')
  if (approval === undefined) {
    throw new Error(`${toolName} needs the user's approval to open this connection, but no approval service is composed here.`)
  }
  if (exec?.agent === undefined) {
    throw new Error(`${toolName} needs the user's approval to open this connection, but this call has no agent to route it through.`)
  }
  let outcome
  try {
    outcome = await approval.request({
      agent: exec.agent,
      toolName,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason,
      displayReason: { en, zh },
      ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${toolName} could not obtain approval (${message}); the connection was not opened.`)
  }
  if (outcome !== 'allowed-once') {
    throw new Error(`The connection was not opened: approval outcome "${String(outcome)}".`)
  }
}

/** Default credential key for one remote connection. */
export function defaultPasswordKey(driver, baseUrl) {
  let host = 'DB'
  try {
    host = new URL(baseUrl).hostname
  } catch {
    /* keep the fallback */
  }
  const safe = host.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'DB'
  return `SQL_${driver.toUpperCase()}_${safe}_PASSWORD`
}

/**
 * Resolve a database password from the DSH credential store, then the
 * environment. The value never enters a tool argument or a result.
 *
 * @param {object} ctx - plugin context.
 * @param {{ driver: string, baseUrl?: string, passwordKey?: string }} options - connection facts.
 * @returns {Promise<{ value: string, key: string }>} the secret and the key used.
 */
export async function resolvePassword(ctx, { driver, baseUrl, passwordKey }) {
  const key = typeof passwordKey === 'string' && passwordKey.trim() !== ''
    ? passwordKey.trim()
    : defaultPasswordKey(driver, baseUrl ?? '')
  const credentials = ctx.get('credentials')
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(key)
      if (hit !== undefined && typeof hit.value === 'string' && hit.value !== '') {
        return { value: hit.value, key }
      }
    } catch {
      /* not branded or not available: fall through to the environment */
    }
  }
  const fromEnv = process.env[key]
  if (typeof fromEnv === 'string' && fromEnv !== '') return { value: fromEnv, key }
  throw new Error(
    `No password for ${driver} ${baseUrl ?? ''}. Store credential "${key}" in Settings → Credentials, ` +
      `or export the "${key}" environment variable.`,
  )
}
