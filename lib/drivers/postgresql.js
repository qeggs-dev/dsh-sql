/**
 * PostgreSQL driver (pg, vendored).
 *
 * @module @qeggs-dev/dsh-sql/lib/drivers/postgresql
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeValue, toPostgresPlaceholders, uniqueColumns } from '../sql.js'

const here = dirname(fileURLToPath(import.meta.url))
const vendorRequire = createRequire(join(here, '..', '..', 'vendor', 'package.json'))
let pg
function loadPg() {
  if (pg === undefined) pg = vendorRequire('pg')
  return pg
}

function parseBaseUrl(baseUrl) {
  const url = new URL(baseUrl)
  return {
    host: url.hostname,
    port: url.port === '' ? 5432 : Number(url.port),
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
 * SELECT listing the current schema's tables that match one schema pattern.
 *
 * @param {string|undefined} table - requested table name or pattern.
 * @returns {{ sql: string, params: string[] }} statement and bindings.
 */
export function postgresTableListQuery(table) {
  const filter = tableNameFilter(table)
  let sql = 'select table_name as name, table_type as type from information_schema.tables where table_schema = current_schema()'
  if (filter.pattern !== undefined) {
    sql += filter.like ? ' and table_name like $1' : ' and table_name = $1'
  }
  return { sql: sql + ' order by table_name', params: filter.pattern === undefined ? [] : [filter.pattern] }
}

export async function connect({ config, baseUrl, username, password, database }) {
  const parsed = parseBaseUrl(baseUrl)
  const Client = loadPg().Client
  const client = new Client({
    host: parsed.host,
    port: parsed.port,
    user: username,
    password,
    database,
    connectionTimeoutMillis: config.connectTimeoutMs,
  })
  await client.connect()
  return {
    driver: 'postgresql',
    target: parsed.host + ':' + parsed.port + '/' + database,
    readOnly: false,
    placeholder: (index) => '$' + index,
    capabilities: {
      dump: false,
      backup: false,
      vacuum: true,
      analyze: true,
      optimize: true,
      integrityCheck: false,
      foreignKeyCheck: false,
      walCheckpoint: false,
    },
    async run(sql, params) {
      const text = toPostgresPlaceholders(sql)
      const values = Array.isArray(params) ? params : params === undefined || params === null ? [] : [params]
      const result = await client.query(text, values)
      if (result.fields !== undefined && result.fields.length > 0) {
        const columns = uniqueColumns(result.fields.map((field) => field.name))
        return {
          columns,
          rows: result.rows.map((row) => {
            const encoded = {}
            for (const key of Object.keys(row)) encoded[key] = encodeValue(row[key])
            return encoded
          }),
          changes: 0,
        }
      }
      return { columns: [], rows: [], changes: Number(result.rowCount ?? 0) }
    },
    async schema({ table, includeSql = false, maxTables = config.maxTables }) {
      const listQuery = postgresTableListQuery(table)
      const tables = await this.run(listQuery.sql, listQuery.params)
      const matched = tables.rows
      const truncated = matched.length > maxTables
      const objects = []
      for (const row of matched.slice(0, maxTables)) {
        const columns = await this.run(
          'select column_name as name, data_type as type, is_nullable as nullable, column_default as def, is_generated as generated from information_schema.columns where table_schema = current_schema() and table_name = $1 order by ordinal_position',
          [row.name],
        )
        const primaryKeys = await this.run(
          "select kcu.column_name as name from information_schema.table_constraints tc join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name and kcu.table_schema = tc.table_schema where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = current_schema() and tc.table_name = $1",
          [row.name],
        )
        const primary = new Set(primaryKeys.rows.map((key) => key.name))
        const indexes = await this.run(
          'select i.relname as name, ix.indisunique as is_unique, ix.indisprimary as is_primary, ix.indpred is not null as is_partial, json_agg(a.attname order by k.ord) as columns from pg_index ix join pg_class i on i.oid = ix.indexrelid join pg_class t on t.oid = ix.indrelid join pg_namespace n on n.oid = t.relnamespace join unnest(ix.indkey) with ordinality as k(attnum, ord) on true join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum where n.nspname = current_schema() and t.relname = $1 group by i.relname, ix.indisunique, ix.indisprimary, ix.indpred order by i.relname',
          [row.name],
        )
        const foreignKeys = await this.run(
          "select kcu.column_name as col, ccu.table_name as ref_table, ccu.column_name as ref_column from information_schema.table_constraints tc join information_schema.key_column_usage kcu on kcu.constraint_name = tc.constraint_name join information_schema.constraint_column_usage ccu on ccu.constraint_name = tc.constraint_name where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = current_schema() and tc.table_name = $1",
          [row.name],
        )
        const triggers = await this.run(
          'select trigger_name as name from information_schema.triggers where event_object_schema = current_schema() and event_object_table = $1',
          [row.name],
        )
        objects.push({
          type: String(row.type).toLowerCase().includes('view') ? 'view' : 'table',
          name: row.name,
          columns: columns.rows.map((column) => ({
            name: column.name,
            type: column.type,
            notNull: String(column.nullable).toUpperCase() === 'NO',
            primaryKey: primary.has(column.name),
            defaultValue: column.def === null ? null : String(column.def),
            hidden: false,
            generated: String(column.generated ?? '').toUpperCase() === 'ALWAYS',
          })),
          indexes: indexes.rows.map((index) => ({
            name: index.name,
            unique: index.is_unique === true,
            origin: index.is_primary === true ? 'primary' : 'index',
            partial: index.is_partial === true,
            columns: index.columns ?? [],
          })),
          foreignKeys: foreignKeys.rows.map((key) => ({ from: key.col, table: key.ref_table, to: key.ref_column })),
          triggers: triggers.rows.map((trigger) => trigger.name),
        })
      }
      return { truncated, objects }
    },
    async dump() {
      throw new Error('SQL dump is only supported for SQLite instances.')
    },
    async admin(op) {
      if (op === 'vacuum') {
        await this.run('VACUUM')
        return { ok: true }
      }
      if (op === 'analyze' || op === 'optimize') {
        await this.run('ANALYZE')
        return { ok: true }
      }
      throw new Error('op "' + op + '" is not supported for PostgreSQL.')
    },
    inTransaction: () => false,
    async close() {
      await client.end()
    },
  }
}
