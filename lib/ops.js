/**
 * Driver-agnostic script execution and query helpers.
 *
 * @module @qeggs-dev/dsh-sql/lib/ops
 */

import { hasTransactionControl, leadingKeyword, splitStatements } from './sql.js'
import { clearTransactionState, isTransactionActive } from './transaction.js'

/**
 * Run SQL text through a connection: one statement with params, or a script
 * that is wrapped in one transaction unless it manages its own.
 *
 * @param {object} conn - connection.
 * @param {string} sql - SQL text.
 * @param {{ config: object, params?: unknown }} options - limits and bindings.
 * @returns {Promise<Record<string, unknown>>} counters and any row result.
 */
export async function execScript(conn, sql, { config, params } = {}) {
  const statements = splitStatements(sql)
  if (statements.length === 0) return { statements: 0, changes: 0 }
  if (params !== undefined && params !== null && statements.length > 1) {
    throw new Error('params is only supported with a single statement.')
  }
  let changes = 0
  let rows
  let lastInsertRowid
  // A transaction opened by sql_transaction (or found open on the connection)
  // belongs to the caller: do not wrap it again and do not roll it back here.
  const externalTransaction = isTransactionActive(conn) || (typeof conn.inTransaction === 'function' && conn.inTransaction() === true)
  const atomic = statements.length > 1 && !hasTransactionControl(statements) && !externalTransaction
  if (atomic) await conn.run('BEGIN')
  try {
    for (const statement of statements) {
      const result = await conn.run(statement, params, { maxRows: config.maxRows, maxBytes: config.maxBytes })
      changes += result.changes
      if (result.lastInsertRowid !== undefined) lastInsertRowid = result.lastInsertRowid
      if (result.columns.length > 0) rows = result
    }
    if (atomic) await conn.run('COMMIT')
  } catch (error) {
    if (atomic) {
      try {
        await conn.run('ROLLBACK')
      } catch {
        /* the transaction may already be gone */
      }
    }
    throw error
  }
  if (statements.some((statement) => ['commit', 'rollback', 'end'].includes(leadingKeyword(statement)))) {
    clearTransactionState(conn)
  }
  if (externalTransaction) {
    return { statements: statements.length, changes, ...(lastInsertRowid !== undefined ? { lastInsertRowid } : {}), ...(rows ?? {}) }
  }
  if (conn.inTransaction()) {
    try {
      await conn.run('ROLLBACK')
    } catch {
      /* ignore */
    }
    return {
      statements: statements.length,
      changes: 0,
      closedOpenTransaction: true,
      ...(lastInsertRowid !== undefined ? { lastInsertRowid } : {}),
      ...(rows ?? {}),
    }
  }
  return { statements: statements.length, changes, ...(lastInsertRowid !== undefined ? { lastInsertRowid } : {}), ...(rows ?? {}) }
}

/**
 * Run one read-only query and return its rows.
 *
 * @param {object} conn - connection.
 * @param {string} sql - single statement.
 * @param {unknown} params - bindings.
 * @param {{ maxRows: number, maxBytes: number }} limits - result budget.
 * @returns {Promise<{ columns: string[], rows: object[], truncated: boolean }>} result.
 */
export async function queryRows(conn, sql, params, limits) {
  const result = await conn.run(sql, params, limits)
  if (result.columns.length === 0) throw new Error('The statement returns no rows; use sql_exec for writes.')
  return { columns: result.columns, rows: result.rows, truncated: result.truncated === true }
}

/**
 * Insert a JSON array of objects into a table in one transaction.
 *
 * @param {object} conn - connection.
 * @param {string} table - destination table.
 * @param {Array<object>} rows - objects to insert.
 * @param {{ maxRows: number, quoteIdent: (name: string) => string }} options - limits and quoting.
 * @returns {Promise<{ rows: number }>} inserted row count.
 */
export async function importRows(conn, table, rows, { maxRows, quoteIdent }) {
  if (rows.length > maxRows) throw new Error('The import file has ' + rows.length + ' rows, over the ' + maxRows + '-row cap.')
  const ident = quoteIdent(table)
  await conn.run('BEGIN')
  try {
    let inserted = 0
    for (const item of rows) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('Every import row must be a JSON object.')
      const keys = Object.keys(item)
      if (keys.length === 0) continue
      const placeholders = keys.map((_, index) => conn.placeholder(index + 1)).join(', ')
      const columns = keys.map((key) => quoteIdent(key)).join(', ')
      const values = keys.map((key) => importParam(item[key]))
      await conn.run('INSERT INTO ' + ident + ' (' + columns + ') VALUES (' + placeholders + ')', values)
      inserted += 1
    }
    await conn.run('COMMIT')
    return { rows: inserted }
  } catch (error) {
    try {
      await conn.run('ROLLBACK')
    } catch {
      /* ignore */
    }
    throw error
  }
}

/** Convert one JSON value into a bind parameter. */
export function importParam(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number' || typeof value === 'string') return value
  return JSON.stringify(value)
}
