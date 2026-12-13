/**
 * Opened-instance registry: every tool except the lifespan/access tools works
 * on an id this module issued.
 *
 * @module @qeggs-dev/dsh-sql/lib/instances
 */

import { describeIdentity, hashIdentity, requireApproval, resolvePassword } from './access.js'
import { connect as connectMysql } from './drivers/mysql.js'
import { connect as connectPostgresql } from './drivers/postgresql.js'
import { connect as connectSqlite } from './drivers/sqlite.js'

const DRIVERS = new Set(['sqlite', 'mysql', 'postgresql'])

/** Human label for one instance. */
function labelOf(driver, target) {
  return driver + ' · ' + target
}

/**
 * One `sql_status` row for an open instance.
 *
 * `rawTarget` is SQLite-only (the resolved file path used by backup/script
 * checks); MySQL and PostgreSQL entries leave it undefined. DSH 0.3.0
 * snapshots tool output strictly and rejects a value that is not lossless
 * JSON, so optional facts are omitted instead of emitted as `undefined`.
 *
 * @param {object} entry - registry entry.
 * @param {boolean} whitelisted - whether the identity is in the access file.
 * @returns {object} JSON-safe listing row.
 */
export function listEntryRow(entry, whitelisted) {
  const row = {
    id: entry.id,
    driver: entry.driver,
    target: entry.target,
    label: entry.label,
    openedAt: entry.openedAt,
    identityHash: entry.hash,
    whitelisted,
  }
  if (entry.rawTarget !== undefined) row.rawTarget = entry.rawTarget
  return row
}

/**
 * Owns opened connections and their resource ids.
 */
export class InstanceManager {
  #entries = new Map()
  #sequence = 0

  constructor({ config, ctx, scopeFor, access }) {
    this.config = config
    this.ctx = ctx
    this.scopeFor = scopeFor
    this.access = access
  }

  /** Ids currently open. */
  list() {
    return [...this.#entries.values()].map((entry) => listEntryRow(entry, this.access.has(entry.hash)))
  }

  /** One open instance, or a readable error. */
  get(id) {
    const entry = this.#entries.get(String(id))
    if (entry === undefined) {
      throw new Error('No open instance with id "' + id + '". Call sql_lifespan_control with op "open" first, or sql_status to list open ids.')
    }
    return entry
  }

  /** Whether a driver name is accepted. */
  static isDriver(value) {
    return DRIVERS.has(value)
  }

  /**
   * Open one connection: validate, gate on the whitelist/approval, connect and
   * register the instance.
   *
   * @param {object} request - open request.
   * @param {object} exec - tool execution input.
   * @returns {Promise<object>} instance facts.
   */
  async open(request, exec) {
    const driver = String(request.driver ?? '').trim()
    if (!DRIVERS.has(driver)) throw new Error('driver must be "sqlite", "mysql" or "postgresql".')

    let file
    let scope
    let baseUrl
    let username
    let database
    if (driver === 'sqlite') {
      scope = await this.scopeFor(exec?.agent, exec?.signal)
      const resolved = scope.resolve(request.file)
      file = resolved.memory ? ':memory:' : resolved.path.toLowerCase()
    } else {
      if (typeof request.baseUrl !== 'string' || request.baseUrl.trim() === '') {
        throw new Error('baseUrl is required for ' + driver + '.')
      }
      if (typeof request.username !== 'string' || request.username.trim() === '') {
        throw new Error('username is required for ' + driver + '.')
      }
      baseUrl = request.baseUrl.trim()
      username = request.username.trim()
      if (driver === 'postgresql') {
        if (typeof request.database !== 'string' || request.database.trim() === '') {
          throw new Error('database is required for PostgreSQL.')
        }
        database = request.database.trim()
      }
    }

    const described = describeIdentity({ driver, file, baseUrl, username, database })
    const hash = hashIdentity(described.identity)
    const whitelisted = this.access.has(hash)
    if (!whitelisted) {
      await requireApproval(this.ctx, exec, {
        toolName: 'sql_lifespan_control',
        reason: 'Open ' + driver + ' connection to ' + described.target,
        en: 'Open a ' + driver + ' connection to ' + described.target + ' for this session.',
        zh: '为本会话打开到 ' + described.target + ' 的 ' + driver + ' 连接。',
      })
    }

    let conn
    if (driver === 'sqlite') {
      conn = connectSqlite({
        config: this.config,
        scope,
        file: request.file,
        create: request.create === true,
        readOnly: request.readOnly === true,
      })
    } else {
      const password = await resolvePassword(this.ctx, { driver, baseUrl, passwordKey: request.passwordKey })
      conn = driver === 'mysql'
        ? await connectMysql({ config: this.config, baseUrl, username, password: password.value, database })
        : await connectPostgresql({ config: this.config, baseUrl, username, password: password.value, database })
    }

    const label = labelOf(driver, conn.target)
    const entry = {
      id: '',
      driver,
      target: conn.target,
      label,
      hash,
      conn,
      rawTarget: conn.rawTarget,
      handle: undefined,
      openedAt: new Date().toISOString(),
      sessionId: exec?.agent?.session?.header?.id,
    }

    const backend = this.ctx.get('backendResources')
    if (backend !== undefined && typeof backend.register === 'function') {
      try {
        entry.handle = backend.register({
          kind: 'sql',
          label,
          detail: driver + ' connection',
          value: conn,
          sessionId: entry.sessionId,
          cancel: () => this.#closeEntry(entry.id),
        })
        entry.id = String(entry.handle.id)
      } catch {
        entry.handle = undefined
      }
    }
    if (entry.id === '') {
      this.#sequence += 1
      entry.id = 'sql-local-' + this.#sequence
    }
    this.#entries.set(entry.id, entry)
    return {
      id: entry.id,
      driver,
      target: conn.target,
      label,
      identityHash: hash,
      whitelisted,
      openedAt: entry.openedAt,
    }
  }

  /**
   * Close one instance by id.
   *
   * @param {string} id - instance id.
   * @param {string} reason - recorded when the resource registry closes it.
   * @returns {Promise<string>} final status.
   */
  async close(id, reason) {
    const key = String(id)
    const entry = this.#entries.get(key)
    if (entry === undefined) throw new Error('No open instance with id "' + id + '".')
    const backend = this.ctx.get('backendResources')
    if (backend !== undefined && typeof backend.cancel === 'function' && entry.handle !== undefined) {
      await backend.cancel(key, reason)
      return 'closed'
    }
    await this.#closeEntry(key)
    return 'closed'
  }

  async #closeEntry(id) {
    const entry = this.#entries.get(String(id))
    if (entry === undefined) return
    this.#entries.delete(String(id))
    try {
      await entry.conn.close()
    } catch {
      /* already closed */
    }
    try {
      entry.handle?.release?.()
    } catch {
      /* registry gone */
    }
  }

  /** Close every connection (plugin unload). */
  async closeAll() {
    for (const id of [...this.#entries.keys()]) await this.#closeEntry(id)
  }
}
