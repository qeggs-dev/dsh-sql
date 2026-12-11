/**
 * PostgreSQL routine helpers shared by sql_routine: name validation, DDL
 * construction and pg_proc metadata queries.
 *
 * The routine body is trusted SQL by design: it is copied verbatim between
 * dollar-quote delimiters, so it may contain semicolons, comments and several
 * statements. Only the routine name is an identifier and is quoted; the
 * arguments list, return type and language are structural SQL fragments and
 * are rejected if they carry a statement terminator or a comment marker, so a
 * generated statement cannot be split or commented out. The body is never
 * passed through identifier quoting.
 *
 * @module @qeggs-dev/dsh-sql/lib/routines
 */

import { quoteIdent } from './sql.js'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/

/** Markers that could end or comment out a generated statement. */
const FORBIDDEN = [';', '--', '/*', '*/']

/**
 * Validate a routine name: one simple identifier, optionally qualified as
 * `schema.name`.
 *
 * @param {unknown} value - caller-supplied name.
 * @returns {string} the trimmed, unquoted name.
 */
export function assertRoutineName(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('name is required: the routine name, optionally schema-qualified as schema.name.')
  }
  const name = value.trim()
  const parts = name.split('.')
  if (parts.length > 2) throw new Error('name must be a simple identifier or schema.name.')
  for (const part of parts) {
    if (!IDENTIFIER.test(part)) {
      throw new Error(
        'name must be a simple identifier (letters, digits, _ and $; no quotes), optionally schema-qualified with one dot.',
      )
    }
  }
  return name
}

/** Quote a validated name for generated DDL, keeping any schema qualifier. */
function quotedName(value) {
  return assertRoutineName(value)
    .split('.')
    .map((part) => quoteIdent(part))
    .join('.')
}

/**
 * Validate one structural SQL fragment (arguments, return type, language).
 *
 * These fields are raw SQL text, not identifiers, so they cannot be quoted
 * whole; they are accepted only when they cannot terminate or comment out the
 * generated statement.
 *
 * @param {unknown} value - caller-supplied fragment.
 * @param {string} label - field name for error messages.
 * @param {string} fallback - value used when the field is omitted.
 * @param {{ allowEmpty?: boolean }} [options] - whether an empty value is valid.
 * @returns {string} the trimmed fragment.
 */
function fieldText(value, label, fallback, { allowEmpty = false } = {}) {
  const raw = value === undefined || value === null ? fallback : value
  if (typeof raw !== 'string') throw new Error(label + ' must be a string.')
  const text = raw.trim()
  for (const marker of FORBIDDEN) {
    if (text.includes(marker)) {
      throw new Error(
        label + ' must not contain "' + marker + '": generated DDL cannot carry a second statement or a comment marker.',
      )
    }
  }
  if (!allowEmpty && text === '') throw new Error(label + ' must not be empty.')
  return text
}

/**
 * Validate the trusted routine body.
 *
 * The body is SQL by design and is inserted as written; only structural
 * problems are rejected. A literal `$$` would close the dollar-quoted body
 * early, so it is refused rather than silently producing broken DDL.
 *
 * @param {unknown} value - caller-supplied body.
 * @returns {string} the trimmed body.
 */
function bodyText(value) {
  if (value === undefined || value === null) throw new Error('body is required.')
  if (typeof value !== 'string') throw new Error('body must be a string.')
  const body = value.trim()
  if (body === '') throw new Error('body is required.')
  if (body.includes('$$')) {
    throw new Error('body must not contain the $$ dollar-quote delimiter: it would end the routine body early.')
  }
  return body
}

/**
 * Build a PostgreSQL CREATE FUNCTION statement.
 *
 * `body` is trusted SQL: it lands verbatim between `$$` delimiters and is
 * never identifier-quoted. `name` is validated and quoted; `arguments`,
 * `returns` and `language` are validated against statement terminators and
 * comment markers, then emitted as written.
 *
 * @param {object} options - routine definition.
 * @param {string} options.name - routine name, optionally `schema.name`.
 * @param {string} [options.arguments] - identity argument list, e.g. `a integer, b integer`. Defaults to empty.
 * @param {string} [options.returns] - return type. Defaults to `void`.
 * @param {string} [options.language] - implementation language. Defaults to `plpgsql`.
 * @param {string} options.body - function body, trusted SQL.
 * @param {boolean} [options.replace] - emit CREATE OR REPLACE. Defaults to true.
 * @returns {string} the DDL to run.
 */
export function buildCreateRoutine({ name, arguments: argsText, returns, language, body, replace } = {}) {
  const target = quotedName(name)
  const args = fieldText(argsText, 'arguments', '', { allowEmpty: true })
  const resultType = fieldText(returns, 'returns', 'void')
  const lang = fieldText(language, 'language', 'plpgsql')
  const source = bodyText(body)
  const create = replace === false ? 'CREATE FUNCTION' : 'CREATE OR REPLACE FUNCTION'
  return create + ' ' + target + '(' + args + ') RETURNS ' + resultType + ' LANGUAGE ' + lang + ' AS $$' + source + '$$'
}

/**
 * Build a PostgreSQL DROP FUNCTION statement.
 *
 * PostgreSQL identifies a function by its name plus identity arguments, so
 * `arguments` must repeat the definition's argument list exactly; dropping by
 * name alone fails when overloads exist. Procedures are dropped with a
 * different statement (`DROP PROCEDURE`), which this tool does not emit.
 *
 * @param {object} options - routine reference.
 * @param {string} options.name - routine name, optionally `schema.name`.
 * @param {string} [options.arguments] - identity argument list. Defaults to empty.
 * @param {boolean} [options.ifExists] - emit IF EXISTS. Defaults to true.
 * @param {string} [options.kind] - function (default), procedure or routine.
 * @returns {string} the DDL to run.
 */
export function buildDropRoutine({ name, arguments: argsText, ifExists, kind } = {}) {
  const target = quotedName(name)
  const args = fieldText(argsText, 'arguments', '', { allowEmpty: true })
  const keyword = String(kind ?? 'function').toLowerCase()
  if (!['function', 'procedure', 'routine'].includes(keyword)) {
    throw new Error('kind must be function, procedure or routine.')
  }
  return 'DROP ' + keyword.toUpperCase() + ' ' + (ifExists === false ? '' : 'IF EXISTS ') + target + '(' + args + ')'
}

/**
 * List the functions and procedures in the current schema.
 *
 * The result is mapped to the tool's output shape: `prokind` `f`/`p` becomes
 * `function`/`procedure`, and arguments/returns come from PostgreSQL's own
 * identity and result renderers so overloads stay distinguishable.
 *
 * @param {object} conn - open PostgreSQL connection.
 * @returns {Promise<Array<{ name: string, kind: string, arguments: string, returns: string | null, language: string }>>} routine rows.
 */
export async function listRoutines(conn) {
  const result = await conn.run(
    'select p.proname as name, p.prokind as kind, ' +
      'pg_get_function_identity_arguments(p.oid) as arguments, ' +
      'pg_get_function_result(p.oid) as returns, l.lanname as language ' +
      'from pg_proc p join pg_namespace n on n.oid = p.pronamespace ' +
      'join pg_language l on l.oid = p.prolang ' +
      "where n.nspname = current_schema() and p.prokind in ('f', 'p') " +
      'order by p.proname, arguments',
  )
  return result.rows.map((row) => ({
    name: row.name,
    kind: row.kind === 'p' ? 'procedure' : 'function',
    arguments: row.arguments === null || row.arguments === undefined ? '' : String(row.arguments),
    returns: row.returns === null || row.returns === undefined ? null : String(row.returns),
    language: row.language === null || row.language === undefined ? '' : String(row.language),
  }))
}
