/**
 * MySQL driver (mysql2, vendored).
 *
 * @module @qeggs-dev/dsh-sql/lib/drivers/mysql
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { watchConnection } from './connection-watch.js'
import { encodeValue, quoteIdent, uniqueColumns } from '../sql.js'

const here = dirname(fileURLToPath(import.meta.url))
const vendorRequire = createRequire(join(here, '..', '..', 'vendor', 'package.json'))
let mysql
function loadMysql() {
  if (mysql === undefined) mysql = vendorRequire('mysql2/promise')
  return mysql
}

function parseBaseUrl(baseUrl) {
  const url = new URL(baseUrl)
  return {
    host: url.hostname,
    port: url.port === '' ? 3306 : Number(url.port),
    database: url.pathname.replace(/^\//, '') || undefined,
  }
}

/**
 * Normalize a `schema({ table })` pattern: `*` becomes `%`, and the pattern is
 * a LIKE pattern only when it contains a wildcard (`%` or `_`).
 *
 * @param {string|undefined} table - requested table name or pattern.
 * @returns {{ pattern: string|undefined, like: boolean }} normalized filter.
 */
export function tableNameFilter(table) {
  const value = table === undefined || table === null ? '' : String(table)
  if (value === '') return { pattern: undefined, like: false }
  const pattern = value.replaceAll('*', '%')
  return { pattern, like: /[%_]/.test(pattern) }
}

/**
 * SELECT listing the current database's tables that match one schema pattern.
 *
 * @param {string|undefined} table - requested table name or pattern.
 * @returns {{ sql: string, params: string[] }} statement and bindings.
 */
export function mysqlTableListQuery(table) {
  const filter = tableNameFilter(table)
  let sql = 'select table_name as name, table_type as type from information_schema.tables where table_schema = database()'
  const params = []
  if (filter.pattern !== undefined) {
    sql += filter.like ? ' and table_name like ?' : ' and table_name = ?'
    params.push(filter.pattern)
  }
  return { sql: sql + ' order by table_name', params }
}

/**
 * Build a schema-only dump for the current database from `SHOW CREATE TABLE`.
 *
 * @param {(sql: string) => Promise<{ rows: object[] }>} run - statement runner.
 * @returns {Promise<{ text: string, bytes: number, tables: number, rows: number }>} dump.
 */
export async function dumpMysqlSchema(run) {
  const tables = await run(
    "select table_name as name from information_schema.tables where table_schema = database() and table_type = 'BASE TABLE' order by table_name",
  )
  const statements = []
  for (const table of tables.rows) {
    const created = await run('SHOW CREATE TABLE ' + quoteIdent(table.name, 'mysql'))
    const row = created.rows[0]
    const ddl = row === undefined ? undefined : row['Create Table'] ?? Object.values(row)[1]
    if (typeof ddl !== 'string' || ddl === '') throw new Error('SHOW CREATE TABLE returned no DDL for table ' + table.name + '.')
    statements.push(ddl)
  }
  const text = statements.length === 0 ? '' : statements.join(';\n') + ';\n'
  return { text, bytes: Buffer.byteLength(text), tables: statements.length, rows: 0 }
}

export function mysqlConnectionOptions(config, { host, port, user, password, database }) {
  return {
    host,
    port,
    user,
    password,
    database,
    connectTimeout: config.connectTimeoutMs,
    multipleStatements: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
    // MySQL 8 caching_sha2_password: fetching the server RSA key without TLS is
    // a MITM risk, so it stays opt-in; TLS is the safer alternative.
    allowPublicKeyRetrieval: config.mysqlAllowPublicKeyRetrieval === true,
    ...(config.mysqlSsl === true
      ? { ssl: { rejectUnauthorized: config.mysqlSslRejectUnauthorized !== false } }
      : {}),
  }
}

export function explainMysqlError(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (/caching_sha2_password/i.test(message) && /(RSA public key|allowPublicKeyRetrieval)/i.test(message)) {
    return new Error(
      message +
        '\nHint: set mysqlAllowPublicKeyRetrieval: true for a non-TLS server (accepts the MITM risk), ' +
        'or mysqlSsl: true (add mysqlSslRejectUnauthorized: false for a self-signed certificate).',
    )
  }
  return error instanceof Error ? error : new Error(message)
}

/** Driver capabilities: MySQL supports schema-only dumps, no backups or VACUUM. */
export const MYSQL_CAPABILITIES = Object.freeze({
  dump: true,
  backup: false,
  vacuum: false,
  analyze: true,
  optimize: true,
  integrityCheck: true,
  foreignKeyCheck: false,
  walCheckpoint: false,
})

export async function connect({ config, baseUrl, username, password, database }) {
  const parsed = parseBaseUrl(baseUrl)
  let client
  try {
    client = await loadMysql().createConnection(
      mysqlConnectionOptions(config, {
        host: parsed.host,
        port: parsed.port,
        user: username,
        password,
        database: database ?? parsed.database,
      }),
    )
  } catch (error) {
    throw explainMysqlError(error)
  }
  // mysql2 promise Connections re-emit the core connection's `error`; an
  // unhandled event would end the Host process when the server goes away.
  const target = parsed.host + ':' + parsed.port + ((database ?? parsed.database) ? '/' + (database ?? parsed.database) : '')
  const watch = watchConnection(client, 'MySQL ' + target)
  const dialect = 'mysql'
  return {
    driver: dialect,
    target,
    readOnly: false,
    placeholder: () => '?',
    capabilities: MYSQL_CAPABILITIES,
    async run(sql, params) {
      watch.assertAlive()
      const values = Array.isArray(params) ? params : params === undefined || params === null ? [] : [params]
      const [result, fields] = values.length > 0 ? await client.execute(sql, values) : await client.query(sql)
      if (Array.isArray(result)) {
        const columns = uniqueColumns((fields ?? []).map((field) => field.name))
        return {
          columns,
          rows: result.map((row) => {
            const encoded = {}
            for (const key of Object.keys(row)) encoded[key] = encodeValue(row[key])
            return encoded
          }),
          changes: 0,
        }
      }
      return { columns: [], rows: [], changes: Number(result.affectedRows ?? 0), lastInsertRowid: result.insertId }
    },
    async schema({ table, includeSql = false, maxTables = config.maxTables }) {
      const listQuery = mysqlTableListQuery(table)
      const tables = await this.run(listQuery.sql, listQuery.params)
      const matched = tables.rows
      const truncated = matched.length > maxTables
      const objects = []
      for (const row of matched.slice(0, maxTables)) {
        const columns = await this.run(
          'select column_name as name, column_type as type, is_nullable as nullable, column_default as def, column_key as columnKey, extra from information_schema.columns where table_schema = database() and table_name = ? order by ordinal_position',
          [row.name],
        )
        const indexes = await this.run(
          'select index_name as name, non_unique as nonUnique, seq_in_index as seq, column_name as columnName from information_schema.statistics where table_schema = database() and table_name = ? order by index_name, seq_in_index',
          [row.name],
        )
        const foreignKeys = await this.run(
          'select column_name as col, referenced_table_name as refTable, referenced_column_name as refColumn from information_schema.key_column_usage where table_schema = database() and table_name = ? and referenced_table_name is not null',
          [row.name],
        )
        const triggers = await this.run(
          'select trigger_name as name from information_schema.triggers where event_object_schema = database() and event_object_table = ?',
          [row.name],
        )
        const indexMap = new Map()
        for (const index of indexes.rows) {
          const entry = indexMap.get(index.name) ?? { name: index.name, unique: Number(index.nonUnique) === 0, origin: 'index', partial: false, columns: [] }
          entry.columns.push(index.columnName)
          indexMap.set(index.name, entry)
        }
        objects.push({
          type: String(row.type).toLowerCase().includes('view') ? 'view' : 'table',
          name: row.name,
          ...(includeSql ? {} : {}),
          columns: columns.rows.map((column) => ({
            name: column.name,
            type: column.type,
            notNull: String(column.nullable).toUpperCase() === 'NO',
            primaryKey: column.columnKey === 'PRI',
            defaultValue: column.def === null ? null : String(column.def),
            hidden: false,
            generated: String(column.extra ?? '').toUpperCase().includes('GENERATED'),
          })),
          indexes: [...indexMap.values()],
          foreignKeys: foreignKeys.rows.map((key) => ({ from: key.col, table: key.refTable, to: key.refColumn })),
          triggers: triggers.rows.map((trigger) => trigger.name),
        })
      }
      return { truncated, objects }
    },
    async dump(include = 'schema') {
      if (include !== 'schema') {
        throw new Error('MySQL dump supports only include "schema": a data dump is only supported for SQLite.')
      }
      return dumpMysqlSchema((sql) => this.run(sql))
    },
    async admin(op) {
      if (op === 'analyze' || op === 'optimize' || op === 'integrity_check') {
        const command = op === 'analyze' ? 'ANALYZE TABLE ' : op === 'optimize' ? 'OPTIMIZE TABLE ' : 'CHECK TABLE '
        const tables = await this.run('select table_name as name from information_schema.tables where table_schema = database()')
        const details = []
        for (const table of tables.rows) {
          const result = await this.run(command + quoteIdent(table.name, 'mysql'))
          details.push(...result.rows)
        }
        return { ok: true, details }
      }
      throw new Error('op "' + op + '" is not supported for MySQL.')
    },
    inTransaction: () => false,
    async close() {
      watch.dispose()
      try {
        await client.end()
      } catch {
        /* already closed by the server */
      }
    },
  }
}
