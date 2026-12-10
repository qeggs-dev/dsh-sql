/**
 * SQLite driver: one synchronous connection behind the common interface, with
 * the same sandbox and authorizer rules as before the SQL client refactor.
 *
 * @module @qeggs-dev/dsh-sql/lib/drivers/sqlite
 */

import { mkdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { encodeRow, encodeValue, isDmlStatement, quoteIdent, sqlLiteral, uniqueColumns } from '../sql.js'

let sqliteModule

/** Load Node's built-in SQLite binding once. */
export function loadSqlite() {
  if (sqliteModule !== undefined) return sqliteModule
  try {
    const require = createRequire(import.meta.url)
    sqliteModule = require('node:sqlite')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      'This Host runtime has no usable node:sqlite (' + detail + '). The SQLite driver needs the built-in sqlite module (Node 24+ verified).',
    )
  }
  return sqliteModule
}

const DENIED_PRAGMAS = new Set(['writable_schema', 'data_store_directory', 'temp_store_directory', 'load_extension'])
const DENIED_FUNCTIONS = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer'])
const READ_ONLY_DENIED_ACTIONS = [
  'SQLITE_INSERT', 'SQLITE_UPDATE', 'SQLITE_DELETE',
  'SQLITE_CREATE_INDEX', 'SQLITE_CREATE_TABLE', 'SQLITE_CREATE_TEMP_INDEX', 'SQLITE_CREATE_TEMP_TABLE',
  'SQLITE_CREATE_TEMP_TRIGGER', 'SQLITE_CREATE_TEMP_VIEW', 'SQLITE_CREATE_TRIGGER', 'SQLITE_CREATE_VIEW',
  'SQLITE_CREATE_VTABLE', 'SQLITE_DROP_INDEX', 'SQLITE_DROP_TABLE', 'SQLITE_DROP_TEMP_INDEX',
  'SQLITE_DROP_TEMP_TABLE', 'SQLITE_DROP_TEMP_TRIGGER', 'SQLITE_DROP_TEMP_VIEW', 'SQLITE_DROP_TRIGGER',
  'SQLITE_DROP_VIEW', 'SQLITE_DROP_VTABLE', 'SQLITE_ALTER_TABLE', 'SQLITE_REINDEX', 'SQLITE_ANALYZE',
  'SQLITE_TRANSACTION', 'SQLITE_SAVEPOINT', 'SQLITE_ATTACH',
]

function bindArgs(stmt, method, params) {
  if (params === undefined || params === null) return stmt[method]()
  if (Array.isArray(params)) return stmt[method](...params)
  if (typeof params === 'object') return stmt[method](params)
  throw new Error('params must be an array (positional) or an object (named).')
}

function totalChanges(db) {
  return Number(db.prepare('select total_changes() as n').get().n)
}

export function connect({ config, scope, file, create = false, readOnly = false }) {
  const resolved = scope.resolve(file)
  if (!resolved.memory) {
    let exists = false
    try {
      exists = statSync(resolved.path).isFile()
    } catch {
      exists = false
    }
    if (create) {
      if (exists) throw new Error('A database already exists at ' + resolved.display + '; use op "open" instead.')
      mkdirSync(dirname(resolved.path), { recursive: true })
    } else if (!exists) {
      throw new Error('No database file at ' + resolved.display + '; use op "create" to make one.')
    }
  }

  const sqlite = loadSqlite()
  const db = new sqlite.DatabaseSync(resolved.path, {
    readOnly,
    allowExtension: false,
    timeout: config.busyTimeoutMs,
    open: true,
  })

  let allowAttach = false
  let readOnlyCall = false
  const C = sqlite.constants ?? {}
  const readOnlyDenied = new Set(READ_ONLY_DENIED_ACTIONS.map((name) => C[name]).filter((code) => typeof code === 'number'))
  db.setAuthorizer((action, arg1, arg2) => {
    try {
      if (action === C.SQLITE_ATTACH && allowAttach !== true) return C.SQLITE_DENY ?? 1
      if (readOnlyCall === true && readOnlyDenied.has(action)) return C.SQLITE_DENY ?? 1
      if (action === C.SQLITE_PRAGMA && DENIED_PRAGMAS.has(String(arg1 ?? '').toLowerCase())) return C.SQLITE_DENY ?? 1
      if (action === C.SQLITE_FUNCTION && DENIED_FUNCTIONS.has(String(arg2 ?? '').toLowerCase())) return C.SQLITE_DENY ?? 1
      return C.SQLITE_OK ?? 0
    } catch {
      return C.SQLITE_DENY ?? 1
    }
  })
  if (typeof db.enableDefensive === 'function') db.enableDefensive(true)
  if (typeof db.enableLoadExtension === 'function') db.enableLoadExtension(false)

  function run(sql, params, limits = {}) {
    const maxRows = limits.maxRows ?? config.maxRows
    const maxBytes = limits.maxBytes ?? config.maxBytes
    const before = totalChanges(db)
    const statement = db.prepare(sql)
    statement.setReadBigInts(true)
    if (statement.columns().length === 0) {
      const result = bindArgs(statement, 'run', params)
      return {
        columns: [],
        rows: [],
        changes: totalChanges(db) - before,
        lastInsertRowid: isDmlStatement(sql) ? encodeValue(result.lastInsertRowid) : undefined,
      }
    }
    statement.setReturnArrays(true)
    const columns = uniqueColumns(statement.columns().map((column) => column.name))
    const rows = []
    let bytes = 0
    let truncated = false
    const iterator = bindArgs(statement, 'iterate', params)
    try {
      for (const values of iterator) {
        const row = {}
        for (let index = 0; index < columns.length; index += 1) row[columns[index]] = encodeValue(values[index])
        const size = JSON.stringify(row).length
        if (rows.length >= maxRows || bytes + size > maxBytes) {
          truncated = true
          break
        }
        rows.push(row)
        bytes += size
      }
    } finally {
      iterator.return?.()
    }
    return { columns, rows, changes: totalChanges(db) - before, truncated }
  }

  function schema({ table, includeSql = false, maxTables = config.maxTables } = {}) {
    const objects = db
      .prepare(
        "select type, name, tbl_name as tableName, sql from sqlite_master " +
          "where type in ('table', 'view') and name not like 'sqlite_%' escape '\\' order by name",
      )
      .all()
    const matcher = (name) => {
      if (table === undefined || table === '') return true
      const like = String(table).replaceAll('*', '%')
      if (!/[%_]/.test(like)) return name === table
      const body = [...like]
        .map((char) => (char === '%' ? '.*' : char === '_' ? '.' : char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('')
      return new RegExp('^' + body + '$', 'i').test(name)
    }
    const matched = objects.filter((object) => matcher(object.name))
    const truncated = matched.length > maxTables
    const selected = matched.slice(0, maxTables)
    const columnsOf = db.prepare(
      'select name, type, "notnull" as "notNull", dflt_value as "defaultValue", pk as "primaryKey", hidden from pragma_table_xinfo(?)',
    )
    const indexesOf = db.prepare('select name, "unique" as isUnique, origin, partial from pragma_index_list(?)')
    const indexColumns = db.prepare('select name from pragma_index_info(?) order by seqno')
    const foreignKeysOf = db.prepare('select "table" as "table", "from" as "from", "to" as "to" from pragma_foreign_key_list(?)')
    const triggersOf = db.prepare("select name from sqlite_master where type = 'trigger' and tbl_name = ? order by name")
    return {
      truncated,
      objects: selected.map((object) => ({
        type: object.type,
        name: object.name,
        ...(includeSql && object.sql ? { sql: object.sql } : {}),
        columns: columnsOf.all(object.name).map((column) => ({
          name: column.name,
          type: column.type,
          notNull: column.notNull === 1,
          primaryKey: Number(column.primaryKey) > 0,
          defaultValue: column.defaultValue === null ? null : String(column.defaultValue),
          hidden: Number(column.hidden) !== 0,
          generated: Number(column.hidden) >= 2,
        })),
        indexes: indexesOf.all(object.name).map((index) => ({
          name: index.name,
          unique: index.isUnique === 1,
          origin: index.origin,
          partial: index.partial === 1,
          columns: indexColumns.all(index.name).map((column) => column.name),
        })),
        foreignKeys: foreignKeysOf.all(object.name).map((key) => ({ from: key.from, table: key.table, to: key.to })),
        triggers: triggersOf.all(object.name).map((trigger) => trigger.name),
      })),
    }
  }

  function dump(include) {
    const objects = db
      .prepare(
        "select type, name, sql from sqlite_master where sql is not null and name not like 'sqlite_%' escape '\\' " +
          "order by case type when 'table' then 0 when 'index' then 1 when 'view' then 2 when 'trigger' then 3 else 4 end, name",
      )
      .all()
    const parts = ['-- dsh-sql SQL dump', '-- include: ' + include, 'PRAGMA defer_foreign_keys = ON;', 'BEGIN;']
    for (const object of objects) parts.push(object.sql + ';')
    let tables = 0
    let rows = 0
    if (include === 'data' || include === 'all') {
      const dataTables = objects.filter((object) => object.type === 'table' && !/^\s*CREATE\s+VIRTUAL/i.test(object.sql))
      for (const table of dataTables) {
        const columns = db
          .prepare('select name from pragma_table_xinfo(?) where hidden = 0')
          .all(table.name)
          .map((column) => column.name)
        if (columns.length === 0) continue
        const ident = quoteIdent(table.name)
        const columnList = columns.map((column) => quoteIdent(column)).join(', ')
        const statement = db.prepare('select ' + columnList + ' from ' + ident)
        statement.setReturnArrays(true)
        statement.setReadBigInts(true)
        let first = true
        for (const values of statement.iterate()) {
          if (first) {
            parts.push('-- data: ' + table.name)
            first = false
          }
          parts.push('INSERT INTO ' + ident + ' (' + columnList + ') VALUES (' + values.map(sqlLiteral).join(', ') + ');')
          rows += 1
        }
        tables += 1
      }
    }
    parts.push('COMMIT;', '')
    const text = parts.join('\n')
    return { text, bytes: Buffer.byteLength(text), tables, rows }
  }

  function admin(op, { target } = {}) {
    if (op === 'vacuum') {
      allowAttach = true
      try {
        db.exec('VACUUM')
      } finally {
        allowAttach = false
      }
      return { ok: true }
    }
    if (op === 'analyze') {
      db.exec('ANALYZE')
      return { ok: true }
    }
    if (op === 'optimize') {
      db.exec('PRAGMA optimize')
      return { ok: true }
    }
    if (op === 'foreign_key_check') {
      const details = db.prepare('PRAGMA foreign_key_check').all().slice(0, 50).map((row) => encodeRow(row))
      return { ok: details.length === 0, details }
    }
    if (op === 'backup') {
      const bytes = db.serialize()
      return { ok: true, bytes }
    }
    const statement = db.prepare(
      op === 'integrity_check' ? 'PRAGMA integrity_check' : op === 'quick_check' ? 'PRAGMA quick_check' : 'PRAGMA wal_checkpoint(TRUNCATE)',
    )
    const details = statement.all().slice(0, 50).map((row) => encodeRow(row))
    const ok = op === 'wal_checkpoint' || details.length === 0 || details.every((row) => Object.values(row).every((value) => value === 'ok'))
    return { ok, details }
  }

  return {
    driver: 'sqlite',
    target: resolved.display,
    rawTarget: resolved.path,
    readOnly,
    placeholder: () => '?',
    capabilities: {
      dump: true,
      backup: true,
      vacuum: true,
      analyze: true,
      optimize: true,
      integrityCheck: true,
      foreignKeyCheck: true,
      walCheckpoint: true,
    },
    run,
    schema,
    dump,
    admin,
    inTransaction: () => db.isTransaction === true,
    withReadOnly(fn) {
      readOnlyCall = true
      try {
        return fn()
      } finally {
        readOnlyCall = false
      }
    },
    close() {
      try {
        db.close()
      } catch {
        /* already closed */
      }
    },
  }
}
