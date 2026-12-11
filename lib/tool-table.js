/**
 * sql_table tool registration (structured DDL).
 *
 * @module @qeggs-dev/dsh-sql/lib/tool-table
 */

import { buildTableDdl, LOGICAL_TYPES, TABLE_OPERATIONS } from './ddl.js'
import { execScript } from './ops.js'
import { DESCRIPTION_PARAMETER, INSTANCE_PARAMETER, text } from './tool-kit.js'

/**
 * Register sql_table.
 *
 * @param {Function} register - registrar from tool-kit.
 * @param {{ config: object, manager: object, scopeFor: Function, access: object }} deps - collaborators.
 */
export function registerTableTool(register, { manager, config }) {
  register({
    name: 'sql_table',
    description:
      'Create or drop tables, indexes and views from validated identifiers. `create` takes column definitions and maps each logical ' +
      '`type` (' + LOGICAL_TYPES.join(', ') + ') to the instance driver. Composite primary keys become a table-level constraint; ' +
      '`autoIncrement` maps to SQLite AUTOINCREMENT (single INTEGER primary key only), MySQL AUTO_INCREMENT or a PostgreSQL identity. ' +
      'A column `default` is a raw SQL expression inserted as-is (trusted). Names are simple identifiers; PostgreSQL also accepts schema.name.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: {
          type: 'string',
          enum: TABLE_OPERATIONS,
          description: 'create/drop a table, create/drop an index, create/drop a view, or raw to run the SQL in `sql`.',
        },
        name: { type: 'string', description: 'Name of the table, index or view. Required for every op.' },
        table: { type: 'string', description: 'Table for create_index, and for MySQL drop_index (required there); ignored otherwise.' },
        columns: {
          type: 'array',
          description:
            'create: column definitions [{ name, type, primaryKey?, notNull?, default?, unique?, autoIncrement? }]. ' +
            'create_index: non-empty column names.',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'type'],
                properties: {
                  name: { type: 'string' },
                  type: { type: 'string', enum: LOGICAL_TYPES },
                  primaryKey: { type: 'boolean' },
                  notNull: { type: 'boolean' },
                  default: { type: 'string', description: 'Raw SQL default expression, inserted as-is (trusted).' },
                  unique: { type: 'boolean' },
                  autoIncrement: { type: 'boolean' },
                },
              },
            ],
          },
        },
        unique: { type: 'boolean', description: 'create_index only: build a UNIQUE index (default false).' },
        ifExists: {
          type: 'boolean',
          description: 'drop/drop_index/drop_view only: add IF EXISTS (default true; MySQL DROP INDEX has no IF EXISTS).',
        },
        select: { type: 'string', description: 'create_view only: the SELECT or WITH statement the view wraps.' },
        sql: { type: 'string', description: 'raw only: the exact SQL text to run; structured fields are ignored.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'instance', 'driver', 'ok', 'sql'],
        properties: {
          op: { type: 'string' },
          instance: { type: 'string' },
          driver: { type: 'string' },
          ok: { type: 'boolean' },
          sql: { type: 'string' },
          name: { type: 'string' },
          table: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines = [
          value.op + ' ' + (value.name ?? '') + (value.table === undefined ? '' : ' on ' + value.table) +
            ' @ ' + value.instance + ' [' + value.driver + ']: ' + (value.ok ? 'done' : 'not ok'),
          value.sql,
        ]
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const op = String(args?.op ?? '').trim()
      if (op === 'raw') {
        const sql = String(args?.sql ?? '').trim()
        if (sql === '') throw new Error('raw needs sql: the exact SQL text to run.')
        await execScript(entry.conn, sql, { config })
        return { op, instance: entry.id, driver: entry.driver, ok: true, sql }
      }
      // MySQL cannot index TEXT/BLOB/JSON without a prefix length; look up the
      // target column types and add a 255-character prefix where required.
      let prefixes
      if (op === 'create_index' && entry.driver === 'mysql' && Array.isArray(args?.columns)) {
        const tableName = String(args?.table ?? '').trim()
        if (tableName !== '') {
          const types = await entry.conn.run(
            'select column_name as name, data_type as type from information_schema.columns where table_schema = database() and table_name = ?',
            [tableName],
          )
          const byName = new Map(types.rows.map((row) => [String(row.name).toLowerCase(), String(row.type).toLowerCase()]))
          const longTypes = new Set([
            'text', 'tinytext', 'mediumtext', 'longtext',
            'blob', 'tinyblob', 'mediumblob', 'longblob', 'json',
          ])
          const found = {}
          for (const column of args.columns) {
            const type = byName.get(String(column).toLowerCase())
            if (type !== undefined && longTypes.has(type)) found[String(column)] = 255
          }
          if (Object.keys(found).length > 0) prefixes = found
        }
      }
      const sql = buildTableDdl({
        driver: entry.driver,
        op,
        name: args?.name,
        table: args?.table,
        columns: args?.columns,
        unique: args?.unique,
        ifExists: args?.ifExists,
        select: args?.select,
        prefixes,
      })
      await entry.conn.run(sql)
      const value = { op, instance: entry.id, driver: entry.driver, ok: true, sql }
      if (args?.name !== undefined) value.name = String(args.name).trim()
      if (args?.table !== undefined) value.table = String(args.table).trim()
      return value
    },
  })
}
