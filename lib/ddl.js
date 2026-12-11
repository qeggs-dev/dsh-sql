/**
 * Structured DDL builders shared by sql_table. Every statement is assembled
 * from validated identifiers and a fixed per-driver type map, so a name or a
 * logical type cannot smuggle extra SQL. Two inputs are the documented
 * exceptions: a column `default` expression and a view `select` body are raw
 * SQL and are inserted verbatim (trusted, the same way a caller's `sql` is).
 *
 * @module @qeggs-dev/dsh-sql/lib/ddl
 */

import { quoteIdent } from './sql.js'

/** Same rule as lib/triggers.js: a name cannot smuggle quotes or dots. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/

/** Logical column types accepted by `create`. */
export const LOGICAL_TYPES = Object.freeze([
  'integer',
  'bigint',
  'text',
  'real',
  'blob',
  'boolean',
  'timestamp',
  'json',
])

/** `sql_table` operations. */
export const TABLE_OPERATIONS = Object.freeze([
  'create',
  'drop',
  'create_index',
  'drop_index',
  'create_view',
  'drop_view',
  'raw',
])

/** Logical column type -> driver SQL type. */
const TYPE_SQL = Object.freeze({
  sqlite: Object.freeze({
    integer: 'INTEGER',
    bigint: 'BIGINT',
    text: 'TEXT',
    real: 'REAL',
    blob: 'BLOB',
    boolean: 'INTEGER',
    timestamp: 'TEXT',
    json: 'TEXT',
  }),
  mysql: Object.freeze({
    integer: 'INT',
    bigint: 'BIGINT',
    text: 'TEXT',
    real: 'DOUBLE',
    blob: 'BLOB',
    boolean: 'TINYINT(1)',
    timestamp: 'DATETIME',
    json: 'JSON',
  }),
  postgresql: Object.freeze({
    integer: 'INTEGER',
    bigint: 'BIGINT',
    text: 'TEXT',
    real: 'DOUBLE PRECISION',
    blob: 'BYTEA',
    boolean: 'BOOLEAN',
    timestamp: 'TIMESTAMPTZ',
    json: 'JSONB',
  }),
})

/** Validate a supported driver name. */
function assertDriver(driver) {
  if (typeof driver !== 'string' || !Object.hasOwn(TYPE_SQL, driver)) {
    throw new Error('unsupported driver: ' + String(driver))
  }
  return driver
}

/**
 * Validate one simple SQL identifier.
 *
 * @param {unknown} value - identifier to check.
 * @param {string} label - field name for the error.
 * @returns {string} the identifier.
 */
export function assertIdentifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(label + ' must be a simple identifier (letters, digits, _ and $; no quotes or dots).')
  }
  return value
}

/**
 * Quote a name. PostgreSQL accepts `schema.name`; every other driver rejects
 * dots so one object cannot be confused with another schema.
 *
 * @param {unknown} value - name to quote.
 * @param {string} label - field name for the error.
 * @param {string} driver - driver name.
 * @returns {string} quoted name.
 */
function qualified(value, label, driver) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(label + ' is required.')
  const parts = value.trim().split('.')
  if (parts.length > 2) throw new Error(label + ' must be a name or schema.name.')
  if (parts.length === 2 && driver !== 'postgresql') {
    throw new Error('schema-qualified ' + label + ' is only supported for PostgreSQL.')
  }
  return parts.map((part) => quoteIdent(assertIdentifier(part, label), driver)).join('.')
}

/** Read an optional boolean flag. */
function flag(value, label) {
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') throw new Error(label + ' must be a boolean.')
  return value
}

/** `IF EXISTS` for the drop operations; present unless explicitly disabled. */
function ifExistsClause(value) {
  return value === false ? '' : 'IF EXISTS '
}

/** Validate and normalize the `columns` array of `create`. */
function normalizeColumns(columns) {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error('columns must be a non-empty array of column definitions.')
  }
  const seen = new Set()
  return columns.map((raw, index) => {
    const label = 'columns[' + index + ']'
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(label + ' must be an object.')
    }
    const name = assertIdentifier(raw.name, label + '.name')
    if (seen.has(name)) throw new Error('duplicate column name: ' + name + '.')
    seen.add(name)
    const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : ''
    if (!LOGICAL_TYPES.includes(type)) {
      throw new Error(label + '.type must be one of ' + LOGICAL_TYPES.join(', ') + '.')
    }
    const defaultValue = raw.default
    if (defaultValue !== undefined && defaultValue !== null) {
      if (typeof defaultValue !== 'string' || defaultValue.trim() === '') {
        throw new Error(label + '.default must be a non-empty SQL expression.')
      }
    }
    return {
      name,
      type,
      primaryKey: flag(raw.primaryKey, label + '.primaryKey'),
      notNull: flag(raw.notNull, label + '.notNull'),
      unique: flag(raw.unique, label + '.unique'),
      autoIncrement: flag(raw.autoIncrement, label + '.autoIncrement'),
      default: defaultValue === undefined || defaultValue === null ? undefined : defaultValue.trim(),
    }
  })
}

/** Validate and normalize the `columns` array of `create_index`. */
function normalizeIndexColumns(columns) {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw new Error('columns must be a non-empty array of column names.')
  }
  return columns.map((raw, index) => assertIdentifier(raw, 'columns[' + index + ']'))
}

/** One column definition, constraints in a conventional per-driver order. */
function columnDefinition(column, driver) {
  const parts = [quoteIdent(column.name, driver), TYPE_SQL[driver][column.type]]
  if (column.autoIncrement) {
    if (driver === 'sqlite') parts.push('PRIMARY KEY AUTOINCREMENT')
    else if (driver === 'mysql') parts.push('AUTO_INCREMENT')
    else parts.push('GENERATED BY DEFAULT AS IDENTITY')
  }
  if (column.primaryKey && !(driver === 'sqlite' && column.autoIncrement)) parts.push('PRIMARY KEY')
  if (column.notNull) parts.push('NOT NULL')
  if (column.unique) parts.push('UNIQUE')
  if (column.default !== undefined) parts.push('DEFAULT ' + column.default)
  return parts.join(' ')
}

/**
 * Build a CREATE TABLE statement.
 *
 * @param {{ driver: string, name: string, columns: object[] }} options - table definition.
 * @returns {string} the DDL.
 */
export function buildCreateTable({ driver, name, columns }) {
  assertDriver(driver)
  const target = qualified(name, 'name', driver)
  const list = normalizeColumns(columns)
  const primaryKey = list.filter((column) => column.primaryKey)

  if (driver === 'sqlite') {
    const auto = list.filter((column) => column.autoIncrement)
    if (auto.length > 1) throw new Error('SQLite supports one AUTOINCREMENT column per table.')
    const column = auto[0]
    if (column !== undefined && (!column.primaryKey || column.type !== 'integer' || primaryKey.length !== 1)) {
      throw new Error('SQLite autoIncrement requires the column to be the single INTEGER primary key.')
    }
  }

  const definitions = list.map((column) => columnDefinition(column, driver))
  if (primaryKey.length > 1) {
    definitions.push('PRIMARY KEY (' + primaryKey.map((column) => quoteIdent(column.name, driver)).join(', ') + ')')
  }
  return 'CREATE TABLE ' + target + ' (' + definitions.join(', ') + ')'
}

/**
 * Build a DROP TABLE statement.
 *
 * @param {{ driver: string, name: string, ifExists?: boolean }} options - table to drop.
 * @returns {string} the DDL.
 */
export function buildDropTable({ driver, name, ifExists }) {
  assertDriver(driver)
  return 'DROP TABLE ' + ifExistsClause(ifExists) + qualified(name, 'name', driver)
}

/**
 * Build a CREATE INDEX statement.
 *
 * @param {{ driver: string, name: string, table: string, columns: string[], unique?: boolean, prefixes?: Record<string, number> }} options - index definition.
 * @returns {string} the DDL.
 */
export function buildCreateIndex({ driver, name, table, columns, unique, prefixes }) {
  assertDriver(driver)
  const target = qualified(table, 'table', driver)
  const list = normalizeIndexColumns(columns).map((column) => {
    const quoted = quoteIdent(column, driver)
    const prefix = prefixes === undefined ? undefined : prefixes[column]
    if (prefix === undefined) return quoted
    if (driver !== 'mysql') throw new Error('index prefixes are only supported for MySQL.')
    if (!Number.isSafeInteger(prefix) || prefix < 1) throw new Error('index prefix for ' + column + ' must be a positive integer.')
    return quoted + '(' + prefix + ')'
  })
  return (
    'CREATE ' + (flag(unique, 'unique') ? 'UNIQUE ' : '') + 'INDEX ' +
    qualified(name, 'name', driver) + ' ON ' + target + ' (' + list.join(', ') + ')'
  )
}

/**
 * Build a DROP INDEX statement. MySQL needs `ON table` and has no IF EXISTS;
 * SQLite and PostgreSQL take `DROP INDEX [IF EXISTS] name`.
 *
 * @param {{ driver: string, name: string, table?: string, ifExists?: boolean }} options - index to drop.
 * @returns {string} the DDL.
 */
export function buildDropIndex({ driver, name, table, ifExists }) {
  assertDriver(driver)
  const index = qualified(name, 'name', driver)
  if (driver === 'mysql') {
    if (table === undefined || table === null || String(table).trim() === '') {
      throw new Error('table is required for MySQL DROP INDEX.')
    }
    return 'DROP INDEX ' + index + ' ON ' + qualified(table, 'table', driver)
  }
  return 'DROP INDEX ' + ifExistsClause(ifExists) + index
}

/** Validate the raw body of a view: SELECT or WITH, one trailing `;` stripped. */
function normalizeSelect(select) {
  if (typeof select !== 'string' || select.trim() === '') {
    throw new Error('select is required and must be a SELECT or WITH statement.')
  }
  const body = select.trim().replace(/;+\s*$/, '').trim()
  if (!/^(select|with)\b/i.test(body)) throw new Error('select must start with SELECT or WITH.')
  return body
}

/**
 * Build a CREATE VIEW statement.
 *
 * @param {{ driver: string, name: string, select: string }} options - view definition.
 * @returns {string} the DDL.
 */
export function buildCreateView({ driver, name, select }) {
  assertDriver(driver)
  return 'CREATE VIEW ' + qualified(name, 'name', driver) + ' AS ' + normalizeSelect(select)
}

/**
 * Build a DROP VIEW statement.
 *
 * @param {{ driver: string, name: string, ifExists?: boolean }} options - view to drop.
 * @returns {string} the DDL.
 */
export function buildDropView({ driver, name, ifExists }) {
  assertDriver(driver)
  return 'DROP VIEW ' + ifExistsClause(ifExists) + qualified(name, 'name', driver)
}

/**
 * Build the DDL for one `sql_table` operation.
 *
 * @param {{ driver: string, op: string, name?: string, table?: string, columns?: unknown, unique?: boolean, ifExists?: boolean, select?: string, prefixes?: Record<string, number> }} options - operation input.
 * @returns {string} the DDL to run.
 */
export function buildTableDdl({ driver, op, name, table, columns, unique, ifExists, select, prefixes }) {
  assertDriver(driver)
  switch (op) {
    case 'create':
      return buildCreateTable({ driver, name, columns })
    case 'drop':
      return buildDropTable({ driver, name, ifExists })
    case 'create_index':
      return buildCreateIndex({ driver, name, table, columns, unique, prefixes })
    case 'drop_index':
      return buildDropIndex({ driver, name, table, ifExists })
    case 'create_view':
      return buildCreateView({ driver, name, select })
    case 'drop_view':
      return buildDropView({ driver, name, ifExists })
    default:
      throw new Error('op must be "create", "drop", "create_index", "drop_index", "create_view" or "drop_view".')
  }
}
