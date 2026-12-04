/**
 * Lazy connection manager for the configured databases.
 *
 * One `DatabaseSync` per resolved file path is opened on first use and reused,
 * so a multi-statement script in one tool call sees its own earlier writes.
 * Every connection gets an authorizer that blocks the SQL-level escape hatches
 * the path policy cannot see: `ATTACH` (and `VACUUM INTO`, which SQLite
 * authorizes as an attach) plus a few dangerous pragmas and functions.
 *
 * @module @qeggs-dev/dsh-sqlite/lib/database
 */

import { mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

/** `node:sqlite` loaded once, on first use. */
let sqliteModule

/**
 * Load Node's synchronous SQLite binding.
 *
 * @returns {typeof import('node:sqlite')} the module.
 * @throws {Error} when the running Host has no `node:sqlite`.
 */
export function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule
  try {
    const require = createRequire(import.meta.url)
    sqliteModule = require('node:sqlite')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `This Host runtime has no usable node:sqlite (${detail}). ` +
        'The SQLite plugin needs the built-in sqlite module with authorizer support (Node 24+ verified).',
    )
  }
  return sqliteModule
}

/** Pragmas that can move or rewrite data outside the database. */
const DENIED_PRAGMAS = new Set([
  'writable_schema',
  'data_store_directory',
  'temp_store_directory',
  'load_extension',
])

/** Functions that read or write arbitrary host files. */
const DENIED_FUNCTIONS = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer'])

/** Authorizer actions that a read-only call must not perform. */
const READ_ONLY_DENIED_ACTIONS = [
  'SQLITE_INSERT',
  'SQLITE_UPDATE',
  'SQLITE_DELETE',
  'SQLITE_CREATE_INDEX',
  'SQLITE_CREATE_TABLE',
  'SQLITE_CREATE_TEMP_INDEX',
  'SQLITE_CREATE_TEMP_TABLE',
  'SQLITE_CREATE_TEMP_TRIGGER',
  'SQLITE_CREATE_TEMP_VIEW',
  'SQLITE_CREATE_TRIGGER',
  'SQLITE_CREATE_VIEW',
  'SQLITE_CREATE_VTABLE',
  'SQLITE_DROP_INDEX',
  'SQLITE_DROP_TABLE',
  'SQLITE_DROP_TEMP_INDEX',
  'SQLITE_DROP_TEMP_TABLE',
  'SQLITE_DROP_TEMP_TRIGGER',
  'SQLITE_DROP_TEMP_VIEW',
  'SQLITE_DROP_TRIGGER',
  'SQLITE_DROP_VIEW',
  'SQLITE_DROP_VTABLE',
  'SQLITE_ALTER_TABLE',
  'SQLITE_REINDEX',
  'SQLITE_ANALYZE',
  'SQLITE_TRANSACTION',
  'SQLITE_SAVEPOINT',
  'SQLITE_ATTACH',
]

/** SQLite value for "allow". */
const ALLOW = 0

/**
 * Install the authorizer shared by every connection.
 *
 * @param {any} db - `DatabaseSync` instance.
 * @param {ReturnType<typeof loadSqlite>} sqlite - module holding the constants.
 * @param {{ allowAttach: () => boolean, readOnlyCall: () => boolean }} controls - call-scoped flags.
 */
function installAuthorizer(db, sqlite, controls) {
  const C = sqlite.constants ?? {}
  const readOnlyDenied = new Set(
    READ_ONLY_DENIED_ACTIONS.map((name) => C[name]).filter((code) => typeof code === 'number'),
  )
  db.setAuthorizer((action, arg1, arg2) => {
    try {
      if (action === C.SQLITE_ATTACH && controls.allowAttach() !== true) {
        return C.SQLITE_DENY ?? 1
      }
      if (controls.readOnlyCall() === true && readOnlyDenied.has(action)) {
        return C.SQLITE_DENY ?? 1
      }
      if (action === C.SQLITE_PRAGMA) {
        const pragma = String(arg1 ?? '').toLowerCase()
        if (DENIED_PRAGMAS.has(pragma)) return C.SQLITE_DENY ?? 1
      }
      if (action === C.SQLITE_FUNCTION) {
        const fn = String(arg2 ?? '').toLowerCase()
        if (DENIED_FUNCTIONS.has(fn)) return C.SQLITE_DENY ?? 1
      }
      return C.SQLITE_OK ?? ALLOW
    } catch {
      // An authorizer that throws is not a security control; deny instead.
      return C.SQLITE_DENY ?? 1
    }
  })
}

/** Create a missing database directory before SQLite opens the file. */
function ensureParentDirectory(file) {
  mkdirSync(dirname(file), { recursive: true })
}

/** Cache key: read-only and read-write handles differ, and each Session gets its own `:memory:`. */
function entryKey(resolved, readOnly, scope) {
  if (resolved.memory) return `mem|${scope?.sessionId ?? 'process'}|${resolved.path}`
  return `${readOnly ? 'ro' : 'rw'}|${resolved.path.toLowerCase()}`
}

/**
 * Open connections for the configured databases.
 */
export class DatabaseManager {
  /** @type {Map<string, { db: any, spec: object, resolved: object, label: string, id: string, handle?: object, allowAttach: boolean, readOnlyCall: boolean }>} */
  #open = new Map()

  /** Resource id → cache key, so a tool can close one by the id it was given. */
  #ids = new Map()

  /** Fallback id sequence for profiles without backend-resource. */
  #sequence = 0

  /**
   * @param {object} options - manager inputs.
   * @param {ReturnType<import('./config.js').normalizeConfig>} options.config - normalized config.
   * @param {() => any} [options.resources] - provider for `ctx.backendResources`
   *   (resolved per open, so the plugin also loads without that service).
   */
  constructor({ config, resources }) {
    this.config = config
    this.resources = typeof resources === 'function' ? resources : () => undefined
  }

  /** Configured names, in config order. */
  get names() {
    return [...this.config.databases.keys()]
  }

  /**
   * Resolve the database name a tool call refers to.
   *
   * @param {unknown} requested - tool argument, or undefined for the default.
   * @returns {string} a configured name.
   * @throws {Error} when the name is unknown or invalid.
   */
  nameOf(requested) {
    if (requested === undefined || requested === null || requested === '') {
      return this.config.defaultDatabase
    }
    if (typeof requested !== 'string') {
      throw new Error('`database` must be a database name from the plugin config.')
    }
    const name = requested.trim()
    if (!this.config.databases.has(name)) {
      throw new Error(
        `Unknown database "${name}". Available: ${this.names.join(', ')} (defined under databases in the plugin config).`,
      )
    }
    return name
  }

  /**
   * Resolve a configured database without opening it.
   *
   * @param {string} name - configured name.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @returns {{ name: string, spec: { path: string, readOnly: boolean }, resolved: { path: string, display: string, memory: boolean } }}
   */
  describe(name, scope) {
    const spec = this.config.databases.get(name)
    if (spec === undefined) throw new Error(`Unknown database "${name}".`)
    const resolved = scope.resolve(spec.path)
    return { name, spec, resolved }
  }

  /**
   * Resolve what a tool call points at: a configured name, an ad-hoc file path
   * inside the sandbox, or the default database.
   *
   * Only the path is validated here; opening happens in {@link connection}.
   *
   * @param {{ database?: unknown, path?: unknown }} request - tool arguments.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @returns {{ label: string, spec: { path: string, readOnly: boolean }, resolved: { path: string, display: string, memory: boolean } }}
   */
  targetFor(request, scope) {
    const requestedPath = typeof request?.path === 'string' ? request.path.trim() : ''
    const requestedName = typeof request?.database === 'string' ? request.database.trim() : ''
    if (requestedPath !== '' && requestedName !== '') {
      throw new Error('Use either `database` or `path`, not both.')
    }
    if (requestedPath !== '') {
      const resolved = scope.resolve(requestedPath)
      return {
        label: resolved.display,
        spec: { path: requestedPath, readOnly: this.config.readOnly },
        resolved,
      }
    }
    const name = this.nameOf(requestedName === '' ? undefined : requestedName)
    const { spec, resolved } = this.describe(name, scope)
    return { label: name, spec, resolved }
  }

  /**
   * Create a new database file and open it.
   *
   * Fails when the file already exists, so `create` cannot silently reuse or
   * clobber an existing database; an explicit create also bypasses
   * `createIfMissing`.
   *
   * @param {{ path?: unknown }} request - tool arguments.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @returns {{ name: string, id: string, db: any, spec: object, resolved: object }}
   */
  create(request, scope) {
    const target = this.targetFor({ path: request?.path }, scope)
    if (!target.resolved.memory && this.fileExists(target.resolved)) {
      throw new Error(
        `Database already exists: ${target.resolved.display}. ` +
          'Use op "open" to use it, or choose another path.',
      )
    }
    return this.connection({ path: request?.path }, scope, { create: true })
  }

  /**
   * Open (or reuse) one connection.
   *
   * @param {{ database?: unknown, path?: unknown }} request - tool arguments.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @param {{ create?: boolean, mustExist?: boolean }} [options] - `create` bypasses
   *   `createIfMissing`; `mustExist` refuses to create a missing file.
   * @returns {{ name: string, db: any, spec: object, resolved: object, withAttach: <T>(fn: () => T) => T }}
   */
  connection(request, scope, options = {}) {
    const target = this.targetFor(request, scope)
    const { label, spec, resolved } = target
    const key = entryKey(resolved, spec.readOnly, scope)
    const cached = this.#open.get(key)
    if (cached !== undefined) return this.#wrap(label, cached, true)

    if (!resolved.memory) {
      let exists = false
      try {
        exists = statSync(resolved.path).isFile()
      } catch {
        exists = false
      }
      if (!exists) {
        if (options.mustExist === true) {
          throw new Error(
            `Database does not exist: ${resolved.display}. ` +
              'Use op "create" to create it, or point at an existing file.',
          )
        }
        if (spec.readOnly) {
          throw new Error(`Database "${label}" does not exist: ${resolved.display} (configured read-only).`)
        }
        if (this.config.createIfMissing !== true && options.create !== true) {
          throw new Error(
            `Database "${label}" does not exist: ${resolved.display}. ` +
              'Set createIfMissing: true in the plugin config to create it automatically.',
          )
        }
        ensureParentDirectory(resolved.path)
      }
    }

    const sqlite = loadSqlite()
    let db
    try {
      db = new sqlite.DatabaseSync(resolved.path, {
        readOnly: spec.readOnly,
        allowExtension: false,
        timeout: this.config.busyTimeoutMs,
        open: true,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Cannot open database "${label}" (${resolved.display}): ${detail}`)
    }

    const entry = { db, spec, resolved, label, allowAttach: false, readOnlyCall: false, id: '' }
    try {
      if (typeof db.enableDefensive === 'function') db.enableDefensive(true)
      if (typeof db.enableLoadExtension === 'function') db.enableLoadExtension(false)
      installAuthorizer(db, sqlite, {
        allowAttach: () => entry.allowAttach,
        readOnlyCall: () => entry.readOnlyCall,
      })
    } catch (error) {
      try {
        db.close()
      } catch {
        /* already closed */
      }
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Failed to secure database "${label}": ${detail}`)
    }
    this.#open.set(key, entry)
    this.#track(key, label, entry, scope)
    return this.#wrap(label, entry)
  }

  /** Resolve the optional backend-resource service. */
  #service() {
    let service
    try {
      service = this.resources()
    } catch {
      service = undefined
    }
    return service !== undefined && typeof service.register === 'function' ? service : undefined
  }

  /**
   * Publish one open connection as a `backend-resource`, so the Web UI can list
   * it and close it, and so the registry owns its lifecycle.
   *
   * Registration is best effort: a profile without that plugin keeps working
   * and gets a local id instead, so `sqlite_lifespan_control` still works.
   */
  #track(key, label, entry, scope) {
    const service = this.#service()
    if (service !== undefined) {
      const memory = entry.resolved.memory === true
      const title =
        label === entry.resolved.display ? label : `${label} · ${entry.resolved.display}`
      try {
        entry.handle = service.register({
          kind: 'sqlite',
          label: title,
          detail: `${memory ? 'in-memory' : 'file'}${entry.spec.readOnly ? ', read-only' : ''}`,
          sessionId: scope?.sessionId,
          value: entry.db,
          cancel: () => this.#closeTracked(key),
        })
        entry.id = String(entry.handle.id)
        this.#ids.set(entry.id, key)
        return
      } catch {
        entry.handle = undefined
      }
    }
    this.#sequence += 1
    entry.id = `sqlite-local-${this.#sequence}`
    this.#ids.set(entry.id, key)
  }

  /** Describe an open connection by its resource id, or undefined. */
  infoForId(id) {
    const key = this.#ids.get(id)
    if (key === undefined) return undefined
    const entry = this.#open.get(key)
    if (entry === undefined) return undefined
    return {
      id: entry.id,
      database: entry.label,
      path: entry.resolved.display,
      readOnly: entry.spec.readOnly,
      memory: entry.resolved.memory === true,
    }
  }

  /**
   * Close one open connection by resource id.
   *
   * With backend-resource present this goes through the registry, so the UI
   * record and the connection close together; otherwise it closes directly.
   *
   * @param {string} id - id returned by `open` or listed by `sqlite_status`.
   * @param {string} reason - recorded in the registry.
   * @returns {Promise<string>} the final status.
   */
  async closeById(id, reason) {
    const key = this.#ids.get(id)
    if (key === undefined) {
      throw new Error(`No open database with id "${id}". Use sqlite_status to list open ids.`)
    }
    const entry = this.#open.get(key)
    const service = this.#service()
    if (service !== undefined && entry?.handle !== undefined && typeof service.cancel === 'function') {
      const status = await service.cancel(id, reason)
      return String(status)
    }
    this.#closeTracked(key)
    return 'cancelled'
  }

  /** Close one tracked connection and forget it (also used by the resource list). */
  #closeTracked(key) {
    const entry = this.#open.get(key)
    if (entry === undefined) return
    this.#open.delete(key)
    if (entry.id !== '') this.#ids.delete(entry.id)
    try {
      entry.db.close()
    } catch {
      /* already closed */
    }
  }

  /** Add the call-scoped helpers around a cached entry. */
  #wrap(name, entry, reused = false) {
    return {
      name,
      id: entry.id,
      reused,
      db: entry.db,
      spec: entry.spec,
      resolved: entry.resolved,
      /**
       * Run plugin-owned maintenance SQL that needs SQLite's internal temp
       * attach (plain `VACUUM` authorizes as an attach).
       */
      withAttach: (fn) => {
        entry.allowAttach = true
        try {
          return fn()
        } finally {
          entry.allowAttach = false
        }
      },
      /**
       * Run caller SQL with the authorizer denying every write action, so a
       * read-oriented tool cannot change the database even by accident.
       */
      withReadOnly: (fn) => {
        entry.readOnlyCall = true
        try {
          return fn()
        } finally {
          entry.readOnlyCall = false
        }
      },
    }
  }

  /**
   * Summarize one configured database.
   *
   * Opening is read-only and temporary unless the connection already exists, so
   * `sqlite_status` never creates a file or changes journal state.
   *
   * @param {string} name - configured name.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @returns {Record<string, unknown>} JSON-safe summary.
   */
  /**
   * Summarize the database a tool call points at.
   *
   * Opening is read-only and temporary unless the connection already exists, so
   * `sqlite_status` never creates a file or changes journal state.
   *
   * @param {{ database?: unknown, path?: unknown }} request - tool arguments.
   * @param {ReturnType<import('./paths.js').createScope>} scope - call scope.
   * @returns {Record<string, unknown>} JSON-safe summary.
   */
  summary(request, scope) {
    let target
    try {
      target = this.targetFor(request, scope)
    } catch (error) {
      const requested =
        typeof request?.path === 'string'
          ? request.path
          : typeof request?.database === 'string'
            ? request.database
            : ''
      return {
        name: requested,
        path: requested,
        error: error instanceof Error ? error.message : String(error),
        exists: false,
        open: false,
      }
    }
    const { label, spec, resolved } = target
    const key = entryKey(resolved, spec.readOnly, scope)
    const cached = this.#open.get(key)
    const base = {
      name: label,
      path: resolved.display,
      readOnly: spec.readOnly,
      open: cached !== undefined,
      exists: false,
      ...(cached?.id ? { id: cached.id } : {}),
    }
    if (resolved.memory) {
      return { ...base, exists: true, sizeBytes: 0 }
    }
    let stats
    try {
      stats = statSync(resolved.path)
    } catch {
      return base
    }
    const info = {
      ...base,
      exists: stats.isFile(),
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
    }
    if (!info.exists) return info

    const sqlite = loadSqlite()
    let db
    let temporary = false
    try {
      const cached = this.#open.get(key)
      if (cached !== undefined) {
        db = cached.db
      } else {
        db = new sqlite.DatabaseSync(resolved.path, { readOnly: true, allowExtension: false })
        temporary = true
      }
      const get = (sql) => db.prepare(sql).get()
      const count = (type) =>
        db.prepare('select count(*) as n from sqlite_master where type = ?').get(type).n
      return {
        ...info,
        sqliteVersion: get('select sqlite_version() as v').v,
        pageSize: get('pragma page_size').page_size,
        pageCount: get('pragma page_count').page_count,
        journalMode: get('pragma journal_mode').journal_mode,
        userVersion: get('pragma user_version').user_version,
        tables: count('table'),
        views: count('view'),
        indexes: count('index'),
        triggers: count('trigger'),
      }
    } catch (error) {
      return { ...info, error: error instanceof Error ? error.message : String(error) }
    } finally {
      if (temporary) {
        try {
          db?.close()
        } catch {
          /* ignore close races */
        }
      }
    }
  }

  /** SQLite library version reported by the Host runtime. */
  version() {
    const sqlite = loadSqlite()
    const db = new sqlite.DatabaseSync(':memory:')
    try {
      return db.prepare('select sqlite_version() as v').get().v
    } finally {
      db.close()
    }
  }

  /** Whether a resolved database file already exists. */
  fileExists(resolved) {
    if (resolved.memory) return true
    try {
      return statSync(resolved.path).isFile()
    } catch {
      return false
    }
  }

  /** Absolute paths of every file database currently open (lowercased). */
  openPaths() {
    const paths = []
    for (const entry of this.#open.values()) {
      if (!entry.resolved.memory) paths.push(entry.resolved.path.toLowerCase())
    }
    return paths
  }

  /** Close every connection owned by this plugin instance. */
  closeAll() {
    for (const [key, entry] of [...this.#open]) {
      this.#open.delete(key)
      if (entry.id !== '') this.#ids.delete(entry.id)
      entry.allowAttach = false
      entry.readOnlyCall = false
      try {
        entry.db.close()
      } catch {
        /* a connection may already be closed after a fatal error */
      }
      // Stop tracking without running the cancel callback again: the database
      // is already closed, and the registry only needs to forget the record.
      try {
        entry.handle?.release()
      } catch {
        /* the registry may already be gone */
      }
    }
    this.#open.clear()
  }
}
