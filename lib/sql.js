/**
 * SQL text helpers shared by every driver: statement splitting, placeholder
 * dialects, literal/identifier quoting, value encoding and error translation.
 *
 * @module @qeggs-dev/dsh-sql/lib/sql
 */

/** Quote characters that can contain a statement terminator. */
const QUOTES = new Map([
  ["'", "'"],
  ['"', '"'],
  ['`', '`'],
  ['[', ']'],
])

/**
 * Split SQL into top-level statements, ignoring terminators inside strings,
 * quoted identifiers, `--` lines and `/* ... *\/` blocks.
 *
 * @param {string} sql - raw SQL text.
 * @returns {string[]} trimmed, non-empty statements.
 */
export function splitStatements(sql) {
  const statements = []
  let start = 0
  let index = 0
  let content = false
  const text = String(sql ?? '')

  while (index < text.length) {
    const char = text[index]
    if (char === '-' && text[index + 1] === '-') {
      const newline = text.indexOf('\n', index + 2)
      index = newline === -1 ? text.length : newline + 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    const close = QUOTES.get(char)
    if (close !== undefined) {
      content = true
      index += 1
      while (index < text.length) {
        if (text[index] === close) {
          if (text[index + 1] === close) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === ';') {
      if (content) {
        const statement = text.slice(start, index).trim()
        if (statement !== '') statements.push(statement)
      }
      content = false
      index += 1
      start = index
      continue
    }
    if (!/\s/.test(char)) content = true
    index += 1
  }
  if (content) {
    const tail = text.slice(start).trim()
    if (tail !== '') statements.push(tail)
  }
  return mergeTriggerBodies(statements)
}

/** Re-join the pieces of a CREATE TRIGGER body split at its internal semicolons. */
function mergeTriggerBodies(statements) {
  const merged = []
  for (const statement of statements) {
    const previous = merged[merged.length - 1]
    if (
      previous !== undefined &&
      /^\s*create\s+(?:temp\s+|temporary\s+)?trigger\b/i.test(previous) &&
      !/\bend\s*$/i.test(previous)
    ) {
      merged[merged.length - 1] = previous + ';\n' + statement
      continue
    }
    merged.push(statement)
  }
  return merged
}

/**
 * Rewrite `?` placeholders into PostgreSQL's `$1..$n`, skipping strings and
 * comments so a literal question mark is never touched.
 *
 * @param {string} sql - statement using `?`.
 * @returns {string} statement using `$n`.
 */
export function toPostgresPlaceholders(sql) {
  const text = String(sql ?? '')
  let out = ''
  let index = 0
  let position = 0
  while (index < text.length) {
    const char = text[index]
    if (char === '-' && text[index + 1] === '-') {
      const newline = text.indexOf('\n', index + 2)
      const end = newline === -1 ? text.length : newline + 1
      out += text.slice(index, end)
      index = end
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const close = text.indexOf('*/', index + 2)
      const end = close === -1 ? text.length : close + 2
      out += text.slice(index, end)
      index = end
      continue
    }
    const close = QUOTES.get(char)
    if (close !== undefined) {
      let end = index + 1
      while (end < text.length) {
        if (text[end] === close) {
          if (text[end + 1] === close) {
            end += 2
            continue
          }
          end += 1
          break
        }
        end += 1
      }
      out += text.slice(index, end)
      index = end
      continue
    }
    if (char === '?') {
      position += 1
      out += `$${position}`
      index += 1
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** Quote an identifier for generated SQL. */
export function quoteIdent(name, dialect = 'sqlite') {
  const text = String(name)
  if (dialect === 'mysql') return `\`${text.replaceAll('\`', '\`\`')}\``
  return `"${text.replaceAll('"', '""')}"`
}

/** Convert a BigInt to a JSON-safe number or string. */
function jsonSafeBigInt(value) {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value.toString()
}

/**
 * Convert one database value to a JSON value.
 *
 * @param {unknown} value - value produced by a driver.
 * @param {number} [previewBytes] - how many bytes of a BLOB to include.
 * @returns {unknown} JSON-safe value.
 */
export function encodeValue(value, previewBytes = 96) {
  if (typeof value === 'bigint') return jsonSafeBigInt(value)
  if (value instanceof Uint8Array) {
    const slice = value.subarray(0, Math.max(0, previewBytes))
    return {
      $blob: Buffer.from(slice).toString('base64'),
      $bytes: value.byteLength,
      $truncated: value.byteLength > slice.byteLength,
    }
  }
  return value
}

/** Convert one row object to JSON-safe values. */
export function encodeRow(row) {
  const encoded = {}
  for (const [key, value] of Object.entries(row)) encoded[key] = encodeValue(value)
  return encoded
}

/** Shorten SQL for error messages. */
function snippet(sql) {
  const compact = String(sql ?? '').replace(/\s+/g, ' ').trim()
  return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact
}

/** Reasons SQLite's authorizer rejects a statement, in user-facing terms. */
const DENIED_FEATURES = [
  { test: /^\s*attach\b/i, message: 'ATTACH is not supported: the plugin only opens managed database files.' },
  {
    test: /\bvacuum\s+into\b/i,
    message: 'VACUUM INTO is not supported: SQL may not write arbitrary files. Use sql_admin with op "backup".',
  },
  { test: /\bwritable_schema\b/i, message: 'writable_schema is not supported: it bypasses schema validation.' },
  { test: /\bload_extension\s*\(/i, message: 'load_extension() is not supported: the plugin loads no extension modules.' },
  { test: /^\s*detach\b/i, message: 'DETACH is not supported: there is no attached database to detach.' },
]

/**
 * Translate a SQLite authorization failure into an explanation, or return the
 * original error.
 *
 * @param {unknown} error - thrown by a driver.
 * @param {string} sql - the statement that failed.
 * @returns {Error} a clearer error when the message is recognizable.
 */
export function explainSqlError(error, sql) {
  const message = error instanceof Error ? error.message : String(error)
  if (/authorization denied|not authorized/i.test(message)) {
    for (const feature of DENIED_FEATURES) {
      if (feature.test.test(sql)) return new Error(`${feature.message} (statement: ${snippet(sql)})`)
    }
    return new Error(`The database rejected the statement: ${message} (statement: ${snippet(sql)})`)
  }
  if (/attempt to write a readonly database/i.test(message)) {
    return new Error(`The database is open read-only; the write was refused (statement: ${snippet(sql)}).`)
  }
  return error instanceof Error ? error : new Error(message)
}

/** Longest text block copied into a tool result for one BLOB. */
export const BLOB_PREVIEW_BYTES = 96

/** Statement-leading keywords that change data or schema. */
const WRITE_KEYWORDS = new Set([
  'insert', 'update', 'delete', 'replace', 'create', 'drop', 'alter', 'vacuum',
  'reindex', 'analyze', 'attach', 'detach', 'begin', 'commit', 'end', 'rollback',
  'savepoint', 'release', 'truncate', 'grant', 'revoke', 'call',
])

/** Leading keywords of statements that write rows (DML). */
const DML_KEYWORDS = new Set(['insert', 'replace', 'update', 'delete'])

/** Leading keywords that manage transactions. */
const TRANSACTION_KEYWORDS = new Set(['begin', 'commit', 'end', 'rollback', 'savepoint', 'release'])

/** First keyword of a statement, lowercased. */
export function leadingKeyword(sql) {
  const match = /^\s*([A-Za-z]+)/.exec(String(sql ?? ''))
  return match === null ? '' : match[1].toLowerCase()
}

/** `true` when the statement changes data or schema. */
export function isWriteStatement(sql) {
  return WRITE_KEYWORDS.has(leadingKeyword(sql))
}

/** `true` when the statement writes rows. */
export function isDmlStatement(sql) {
  return DML_KEYWORDS.has(leadingKeyword(sql))
}

/** `true` when a PRAGMA assignment would change connection state. */
export function isPragmaWrite(sql) {
  return /^\s*pragma\s+[\w.]+\s*=/i.test(String(sql ?? ''))
}

/** `true` when a script manages its own transaction. */
export function hasTransactionControl(statements) {
  return statements.some((statement) => TRANSACTION_KEYWORDS.has(leadingKeyword(statement)))
}

/** Make column names unique so a row object cannot silently drop a duplicate. */
export function uniqueColumns(names) {
  const seen = new Map()
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1
    seen.set(name, count)
    return count === 1 ? name : `${name}_${count}`
  })
}

/** Render one value as a SQL literal. */
export function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL'
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  return `'${String(value).replaceAll("'", "''")}'`
}

/** One CSV field: quote when it contains a separator, quote or newline. */
export function csvField(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** One encoded value as CSV text (BLOBs as base64). */
export function csvValue(value) {
  if (value !== null && typeof value === 'object' && '$blob' in value) return value.$blob
  return value === null || value === undefined ? '' : String(value)
}
