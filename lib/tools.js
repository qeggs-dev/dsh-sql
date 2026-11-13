/**
 * The five model-facing tools.
 *
 * Each tool targets either a configured database name or an ad-hoc file path;
 * the tool layer owns argument validation, row/byte budgets and rendering, while
 * `DatabaseManager` owns opening, path policy and the SQL authorizer.
 *
 * Everything a model sees — descriptions and rendered results — is English.
 * Values read from the database are returned verbatim, including non-English
 * text, as `JSON.stringify` output.
 *
 * @module @local/dsh-sqlite/lib/tools
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  encodeRow,
  encodeValue,
  explainSqlError,
  hasTransactionControl,
  isDmlStatement,
  isPragmaWrite,
  isWriteStatement,
  leadingKeyword,
  splitStatements,
  uniqueColumns,
} from './sql.js'

/** One text block, the only content a tool result needs. */
function text(value) {
  return [{ type: 'text', text: value }]
}

/** Read a required SQL string. */
function requireSql(args) {
  const sql = typeof args?.sql === 'string' ? args.sql.trim() : ''
  if (sql === '') throw new Error('`sql` is empty.')
  return sql
}

/** Effective row cap: the smaller of the call's request and the config cap. */
function rowLimit(config, requested) {
  if (requested === undefined || requested === null) return config.maxRows
  const parsed = Number(requested)
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error('`maxRows` must be a positive integer.')
  }
  return Math.min(Math.floor(parsed), config.maxRows)
}

/**
 * Bind `params` through one of `StatementSync`'s execution methods.
 *
 * `run`, `iterate`, `all` and `get` all accept (namedParameters, ...anonymous)
 * the same way, so every path that executes a statement uses this helper rather
 * than re-implementing the binding rules.
 *
 * @param {any} stmt - prepared statement.
 * @param {'run'|'iterate'|'all'|'get'} method - execution method to call.
 * @param {unknown} params - array (positional) or object (named).
 * @returns {any} whatever the method returns.
 */
function invoke(stmt, method, params) {
  if (params === undefined || params === null) return stmt[method]()
  if (Array.isArray(params)) return stmt[method](...params)
  if (typeof params === 'object') return stmt[method](params)
  throw new Error('`params` must be an array (positional) or an object (named).')
}

/** Turn positional/named bindings into what `StatementSync.run` expects. */
function bindParams(stmt, params) {
  return invoke(stmt, 'run', params)
}

/** `total_changes()` — used to attribute changes to a multi-statement script. */
function totalChanges(db) {
  return Number(db.prepare('select total_changes() as n').get().n)
}

/**
 * Read rows with a row cap and a byte budget, stopping the statement early.
 *
 * @param {any} stmt - prepared statement with `setReadBigInts(true)` applied.
 * @param {number} maxRows - row cap.
 * @param {number} maxBytes - JSON byte budget.
 * @param {unknown} params - array (positional) or object (named) bindings.
 * @returns {{ columns: string[], rows: Record<string, unknown>[], truncated: boolean }}
 */
function collectRows(stmt, maxRows, maxBytes, params) {
  const columns = uniqueColumns(stmt.columns().map((column) => column.name))
  const rows = []
  let bytes = 0
  let truncated = false
  // Arrays, not objects: SQLite may return two columns with the same name and
  // an object would silently overwrite the first value.
  stmt.setReturnArrays(true)
  const iterator = invoke(stmt, 'iterate', params)
  try {
    for (const values of iterator) {
      const row = {}
      for (let index = 0; index < columns.length; index += 1) {
        row[columns[index]] = encodeValue(values[index])
      }
      const size = JSON.stringify(row).length
      if (rows.length === 0 && size > maxBytes) {
        throw new Error(
          `The first row alone is ${size} bytes, over the ${maxBytes}-byte budget; ` +
            'select fewer or narrower columns, or truncate the values in SQL.',
        )
      }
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
  return { columns, rows, truncated }
}

/** Compact one SQLite value for a rendered line. */
function renderValue(value) {
  if (value !== null && typeof value === 'object' && '$blob' in value) {
    return `<blob ${value.$bytes} bytes${value.$truncated ? ', truncated' : ''}>`
  }
  return String(value)
}

/** Render a schema result as text plus its JSON. */
function renderSchema(value) {
  const lines = [`${value.database} (${value.path}): ${value.objects.length} object(s)`]
  for (const object of value.objects) {
    const columnList = object.columns
      .map((column) => {
        const flags = []
        if (column.primaryKey) flags.push('PK')
        if (column.notNull) flags.push('NOT NULL')
        if (column.generated) flags.push('generated')
        else if (column.hidden) flags.push('hidden')
        if (column.defaultValue !== null && column.defaultValue !== undefined) {
          flags.push(`default ${column.defaultValue}`)
        }
        return `${column.name} ${column.type || 'ANY'}${flags.length > 0 ? ` [${flags.join(', ')}]` : ''}`
      })
      .join(', ')
    lines.push(`${object.type} ${object.name}: ${columnList || '(no columns)'}`)
    if (object.foreignKeys.length > 0) {
      lines.push(
        `  foreign keys: ${object.foreignKeys
          .map((key) => `${key.from} -> ${key.table}.${key.to ?? 'rowid'}`)
          .join('; ')}`,
      )
    }
    if (object.indexes.length > 0) {
      lines.push(`  indexes: ${object.indexes.map((index) => index.name).join(', ')}`)
    }
    if (object.triggers.length > 0) {
      lines.push(`  triggers: ${object.triggers.map((trigger) => trigger.name).join(', ')}`)
    }
  }
  if (value.truncated) lines.push(`(only the first ${value.objects.length} objects are shown)`)
  lines.push(JSON.stringify(value.objects))
  return text(lines.join('\n'))
}

/** Common `path` parameter, accepted by every tool. */
const PATH_PARAMETER = {
  type: 'string',
  description:
    'Database file to open, relative to the session directory or absolute. It must be inside the sandbox. ' +
    'Use this or `database`, not both.',
}

/** Common `database` parameter. */
const DATABASE_PARAMETER = {
  type: 'string',
  description:
    'Configured database name. Use this or `path`, not both; omitting both selects the default database.',
}

/** SQL bindings accepted by `params`. */
const PARAMS_SCHEMA = {
  description: 'Bindings for `?` (array) or `:name` (object) placeholders.',
  oneOf: [
    {
      type: 'array',
      items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
    },
    { type: 'object', additionalProperties: true },
  ],
}

/**
 * Common `description` parameter: the one-line summary of the call.
 *
 * The transcript row is built by the client's `toolRowModel`, which reads a
 * `description` argument first (falling back to the first string argument) and
 * ignores `presentCall`, so this is the field that makes the row readable.
 */
const DESCRIPTION_PARAMETER = {
  type: 'string',
  description:
    'One line for the transcript row: the database file (or resource id) followed by why this call is needed, ' +
    'e.g. "MEMORY.db - adding the reason column". It is echoed in the result too.',
}

/** Longest accepted description, so a runaway prompt cannot bloat the result. */
const MAX_DESCRIPTION_LENGTH = 500

/**
 * The call's one-line summary.
 *
 * @param {unknown} args - tool arguments.
 * @returns {string} the trimmed summary, or an empty string.
 */
function summaryText(args) {
  const value = args?.description
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Validate the optional `description` argument.
 *
 * @param {unknown} args - tool arguments.
 * @throws {Error} when it is present but not a short string.
 */
function assertSummary(args) {
  const value = args?.description
  if (value === undefined || value === null) return
  if (typeof value !== 'string') throw new Error('`description` must be a string.')
  if (value.trim().length > MAX_DESCRIPTION_LENGTH) {
    throw new Error(`\`description\` must be at most ${MAX_DESCRIPTION_LENGTH} characters.`)
  }
}

/**
 * Append the call's summary line to the rendered result.
 *
 * @param {unknown} blocks - content blocks from the tool's own renderer.
 * @param {string} summary - already-normalized summary text.
 * @returns {unknown} the blocks, with one extra line when a summary exists.
 */
function appendSummary(blocks, summary) {
  const text = summary
  if (text === '' || !Array.isArray(blocks)) return blocks
  const copy = blocks.map((block) => ({ ...block }))
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    if (copy[index].type === 'text' && typeof copy[index].text === 'string') {
      copy[index].text = `${copy[index].text}\nreason: ${text}`
      return copy
    }
  }
  copy.push({ type: 'text', text: `reason: ${text}` })
  return copy
}

/** Longest summary shown in a call card title. */
const CALL_TITLE_SUMMARY = 80

/**
 * The short label of the database a call targets, for the call card title.
 *
 * The transcript row is otherwise just the tool name, so the file name (or the
 * resource id) is the first half of what it shows.
 *
 * @param {unknown} args - tool arguments.
 * @returns {string} a compact subject, or an empty string.
 */
function callSubject(args) {
  const path = typeof args?.path === 'string' ? args.path.trim() : ''
  if (path !== '') return path === ':memory:' ? ':memory:' : basename(path)
  const database = typeof args?.database === 'string' ? args.database.trim() : ''
  if (database !== '') return database
  const id = typeof args?.id === 'string' ? args.id.trim() : ''
  if (id !== '') return id
  return ''
}

/**
 * Build the call card shown while the tool runs: `file · reason`.
 *
 * @param {unknown} args - tool arguments.
 * @param {{ kind?: string, fallback?: string }} [options] - card kind and the
 *   subject used when the call names no database.
 * @returns {{ card: 'generic', title: string, kind: string, rawInput: unknown }}
 */
function callCard(args, options = {}) {
  const subject = callSubject(args) || options.fallback || 'SQLite'
  const summary = summaryText(args)
  const title =
    summary === ''
      ? subject
      : `${subject} · ${summary.length > CALL_TITLE_SUMMARY ? `${summary.slice(0, CALL_TITLE_SUMMARY - 1)}…` : summary}`
  return { card: 'generic', kind: options.kind ?? 'other', title, rawInput: args }
}

/**
 * Register every tool on the plugin context.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} deps - resolved collaborators.
 * @param {ReturnType<import('./config.js').normalizeConfig>} deps.config - config.
 * @param {import('./database.js').DatabaseManager} deps.manager - connections.
 * @param {(agent: unknown, signal: AbortSignal | undefined) => Promise<ReturnType<import('./paths.js').createScope>>} deps.resolveScope
 *   - build the path scope for the calling Session.
 */
/** Call-card kind per tool, so the transcript row is not just "generic". */
const CALL_KINDS = {
  sqlite_status: 'read',
  sqlite_query: 'read',
  sqlite_schema: 'read',
  sqlite_exec: 'execute',
  sqlite_admin: 'execute',
  sqlite_lifespan_control: 'other',
}

/** Subject used when a call names neither a path, a database, nor an id. */
const CALL_FALLBACKS = {
  sqlite_status: 'all databases',
  sqlite_admin: 'SQLite',
  sqlite_lifespan_control: 'SQLite',
}

export function registerTools(ctx, { config, manager, resolveScope }) {
  /** Register a tool as an effect of the plugin so unloading removes it. */
  const register = (definition) => {
    const execute = definition.execute
    const render = definition.output?.render
    const wrapped = {
      ...definition,
      async execute(args, exec) {
        assertSummary(args)
        return execute(args, exec)
      },
      // The call row is otherwise only the tool name: put the file (or resource
      // id) and the caller's reason in it.
      presentCall:
        definition.presentCall ??
        ((args) =>
          callCard(args, {
            kind: CALL_KINDS[definition.name] ?? 'other',
            fallback: CALL_FALLBACKS[definition.name],
          })),
      ...(definition.output === undefined
        ? {}
        : {
            output: {
              ...definition.output,
              ...(render === undefined
                ? {}
                : {
                    render: (args, value) => appendSummary(render(args, value), summaryText(args)),
                  }),
            },
          }),
    }
    return ctx.effect(() => ctx.tools.register(wrapped))
  }

  register({
    name: 'sqlite_status',
    description:
      'List the SQLite databases this plugin can open: name, file path, whether the file exists, its size, ' +
      'table/view/index/trigger counts, journal mode and the SQLite version. It never creates a file; it opens ' +
      'read-only once to collect the statistics. Call it first to learn the available names and the directory that ' +
      'relative paths resolve against.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        database: {
          type: 'string',
          description: 'Show one configured database name. Omit to list every configured database.',
        },
        path: PATH_PARAMETER,
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['sqliteVersion', 'defaultDatabase', 'directory', 'databases'],
        properties: {
          sqliteVersion: { type: 'string' },
          defaultDatabase: { type: 'string' },
          directory: { type: 'string' },
          allowOutsideWorkspace: { type: 'boolean' },
          issues: { type: 'array', items: { type: 'string' } },
          databases: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const lines = [
          `SQLite ${value.sqliteVersion}; default database ${value.defaultDatabase}; session directory ${value.directory}`,
        ]
        for (const entry of value.databases) {
          const state =
            entry.exists === true && typeof entry.sizeBytes === 'number'
              ? `${entry.sizeBytes} bytes`
              : 'missing'
          const extra =
            entry.error !== undefined
              ? `; error: ${entry.error}`
              : entry.tables !== undefined
                ? `; ${entry.tables} tables, ${entry.views} views, ${entry.indexes} indexes, ${entry.triggers} triggers; ${entry.journalMode}`
                : ''
          lines.push(
            `- ${entry.name}: ${entry.path} (${state}${entry.readOnly ? ', read-only' : ''}${entry.id ? `, open as ${entry.id}` : ''}${extra})`,
          )
        }
        if (value.issues.length > 0) lines.push(`Config issues: ${value.issues.join(' ')}`)
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const scope = await resolveScope(exec?.agent, exec?.signal)
      const requestedPath = typeof args?.path === 'string' ? args.path.trim() : ''
      const requested = args?.database
      let databases
      if (requestedPath !== '') {
        databases = [manager.summary({ path: requestedPath }, scope)]
      } else {
        const names =
          requested === undefined || requested === null || requested === ''
            ? manager.names
            : [manager.nameOf(requested)]
        databases = names.map((name) => manager.summary({ database: name }, scope))
      }
      let sqliteVersion = ''
      try {
        sqliteVersion = manager.version()
      } catch (error) {
        sqliteVersion = `unavailable: ${error instanceof Error ? error.message : String(error)}`
      }
      return {
        sqliteVersion,
        defaultDatabase: config.defaultDatabase,
        directory: scope.baseDir,
        allowOutsideWorkspace: scope.allowOutside,
        issues: config.issues,
        databases,
      }
    },
  })

  register({
    name: 'sqlite_query',
    description:
      'Run one query against a SQLite database and return its columns and rows as JSON. It is read-only: write ' +
      'statements are rejected, and a query never creates the database file. It accepts a single statement. Rows ' +
      'and bytes are capped by the plugin config and the result reports when it was truncated.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'One SELECT, WITH, EXPLAIN or read-only PRAGMA statement.' },
        database: DATABASE_PARAMETER,
        path: PATH_PARAMETER,
        params: PARAMS_SCHEMA,
        maxRows: {
          type: 'integer',
          description: 'Rows to return for this call; it can only lower the configured cap.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['database', 'path', 'columns', 'rows', 'rowCount', 'truncated'],
        properties: {
          database: { type: 'string' },
          path: { type: 'string' },
          columns: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          rowCount: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        const head = [`${value.database} (${value.path}): ${value.rowCount} row(s)`]
        if (value.truncated) head.push('truncated: row or byte limit reached')
        head.push(`columns: ${value.columns.join(', ')}`)
        head.push(JSON.stringify(value.rows))
        return text(head.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sql = requireSql(args)
      const statements = splitStatements(sql)
      if (statements.length === 0) throw new Error('`sql` contains no statement.')
      if (statements.length > 1) {
        throw new Error('sqlite_query runs a single statement; use sqlite_exec for scripts.')
      }
      const statement = statements[0]
      // Read-only contract: reject writes before touching the database, and
      // keep the authorizer as a backstop for anything not classified here.
      if (isWriteStatement(statement)) {
        const keyword = leadingKeyword(statement)
        if (keyword === 'vacuum') {
          throw new Error('sqlite_query is read-only; use sqlite_admin with op "vacuum".')
        }
        if (keyword === 'attach' || keyword === 'detach') {
          throw new Error(`sqlite_query is read-only; ${keyword.toUpperCase()} is not supported.`)
        }
        throw new Error('sqlite_query is read-only; use sqlite_exec for writes.')
      }
      if (isPragmaWrite(statement)) {
        throw new Error('sqlite_query is read-only; PRAGMA assignments belong in sqlite_exec.')
      }
      const scope = await resolveScope(exec?.agent, exec?.signal)
      const request = { database: args?.database, path: args?.path }
      const target = manager.targetFor(request, scope)
      // A read must not create a database file as a side effect.
      if (!manager.fileExists(target.resolved)) {
        throw new Error(
          `Database "${target.label}" does not exist: ${target.resolved.display}. ` +
            'Use sqlite_exec to create it.',
        )
      }
      const conn = manager.connection(request, scope)
      try {
        return conn.withReadOnly(() => {
          const stmt = conn.db.prepare(statement)
          stmt.setReadBigInts(true)
          if (stmt.columns().length === 0) {
            throw new Error('The statement returns no rows; use sqlite_exec for writes.')
          }
          const collected = collectRows(
            stmt,
            rowLimit(config, args?.maxRows),
            config.maxBytes,
            args?.params,
          )
          return {
            database: conn.name,
            path: conn.resolved.display,
            columns: collected.columns,
            rows: collected.rows,
            rowCount: collected.rows.length,
            truncated: collected.truncated,
          }
        })
      } catch (error) {
        throw explainSqlError(error, sql)
      }
    },
  })

  register({
    name: 'sqlite_exec',
    description:
      'Run SQLite writes or a script: DDL, INSERT/UPDATE/DELETE, PRAGMA, and several statements separated by ' +
      'semicolons. Returns the row count changed by this call and lastInsertRowid for INSERT/REPLACE. A ' +
      'multi-statement script runs in one transaction unless it manages its own; a transaction left open is rolled ' +
      'back and reported. Use sqlite_query for reads.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'One or more statements, separated by semicolons.' },
        database: DATABASE_PARAMETER,
        path: PATH_PARAMETER,
        params: {
          ...PARAMS_SCHEMA,
          description: 'Bindings for one statement: an array for `?`, an object for `:name`.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['database', 'path', 'statements', 'changes', 'connectionChanges'],
        properties: {
          database: { type: 'string' },
          path: { type: 'string' },
          statements: { type: 'integer' },
          changes: { type: 'integer' },
          connectionChanges: { type: 'integer' },
          closedOpenTransaction: { type: 'boolean' },
          lastInsertRowid: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
          columns: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        const lines = [
          `${value.database} (${value.path}): ${value.statements} statement(s), changes=${value.changes}`,
        ]
        if (value.closedOpenTransaction === true) {
          lines.push('note: the statement left a transaction open; it was rolled back')
        }
        if (value.lastInsertRowid !== undefined) {
          lines.push(`lastInsertRowid=${renderValue(value.lastInsertRowid)}`)
        }
        if (value.columns !== undefined) {
          lines.push(`columns: ${value.columns.join(', ')}`)
          lines.push(JSON.stringify(value.rows))
          if (value.truncated) lines.push('truncated: row or byte limit reached')
        }
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const sql = requireSql(args)
      const statements = splitStatements(sql)
      if (statements.length === 0) throw new Error('`sql` contains no statement.')
      const hasParams = args?.params !== undefined && args?.params !== null
      if (hasParams && statements.length > 1) {
        throw new Error('`params` is only supported with a single statement.')
      }
      // Connection-level state must not leak into later calls.
      if (statements.some((statement) => /^\s*pragma\s+foreign_keys\s*=/i.test(statement))) {
        throw new Error(
          'PRAGMA foreign_keys cannot be changed: foreign-key enforcement is fixed ON for this connection.',
        )
      }
      // Plain VACUUM needs SQLite's internal temporary ATTACH, which the
      // authorizer denies for caller SQL; route it to the dedicated tool.
      const vacuum = statements.find(
        (statement) => /^vacuum\b/i.test(statement) && !/\binto\b/i.test(statement),
      )
      if (vacuum !== undefined) {
        throw new Error('Use sqlite_admin with op "vacuum": caller SQL cannot VACUUM.')
      }
      const scope = await resolveScope(exec?.agent, exec?.signal)
      const conn = manager.connection({ database: args?.database, path: args?.path }, scope)
      const before = totalChanges(conn.db)
      try {
        let result
        if (statements.length === 1) {
          const statement = statements[0]
          const stmt = conn.db.prepare(statement)
          stmt.setReadBigInts(true)
          const after = () => totalChanges(conn.db)
          if (stmt.columns().length > 0) {
            const collected = collectRows(stmt, config.maxRows, config.maxBytes, args?.params)
            result = {
              database: conn.name,
              path: conn.resolved.display,
              statements: 1,
              changes: after() - before,
              connectionChanges: after(),
              columns: collected.columns,
              rows: collected.rows,
              truncated: collected.truncated,
            }
          } else {
            const run = bindParams(stmt, args?.params)
            result = {
              database: conn.name,
              path: conn.resolved.display,
              statements: 1,
              changes: after() - before,
              connectionChanges: after(),
              // `changes` on a DDL statement is the previous DML's count, so the
              // row id is only meaningful for statements that insert rows.
              ...(isDmlStatement(statement)
                ? { lastInsertRowid: encodeValue(run.lastInsertRowid) }
                : {}),
            }
          }
        } else {
          const atomic = !hasTransactionControl(statements)
          if (atomic) conn.db.exec('BEGIN')
          try {
            conn.db.exec(sql)
            if (atomic) conn.db.exec('COMMIT')
          } catch (error) {
            if (atomic) {
              try {
                conn.db.exec('ROLLBACK')
              } catch {
                /* the transaction may already be gone */
              }
            }
            throw error
          }
          const total = totalChanges(conn.db)
          result = {
            database: conn.name,
            path: conn.resolved.display,
            statements: statements.length,
            changes: total - before,
            connectionChanges: total,
          }
        }
        // A script that manages its own transaction may leave one open. Keeping
        // it would make later calls join a transaction the model cannot see, so
        // roll it back and say so instead of silently discarding writes later.
        if (conn.db.isTransaction === true) {
          conn.db.exec('ROLLBACK')
          result.changes = 0
          result.closedOpenTransaction = true
        }
        return result
      } catch (error) {
        let rolledBack = false
        try {
          if (conn.db.isTransaction === true) {
            conn.db.exec('ROLLBACK')
            rolledBack = true
          }
        } catch {
          /* the transaction may already be gone */
        }
        const explained = explainSqlError(error, sql)
        if (rolledBack) {
          explained.message = `${explained.message} (the open transaction was rolled back)`
        }
        throw explained
      }
    },
  })

  register({
    name: 'sqlite_schema',
    description:
      'Read a database schema: tables and views with their columns (type, NOT NULL, default, primary key), ' +
      'foreign keys, indexes and triggers. Pass `table` to inspect a single table or view; % and _ act as LIKE ' +
      'wildcards.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        database: DATABASE_PARAMETER,
        path: PATH_PARAMETER,
        table: {
          type: 'string',
          description: 'Table or view name; % and _ are wildcards. Omit to list all objects up to the config cap.',
        },
        includeSql: {
          type: 'boolean',
          description: 'Include the original CREATE statement. Defaults to false.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['database', 'path', 'objects', 'truncated'],
        properties: {
          database: { type: 'string' },
          path: { type: 'string' },
          truncated: { type: 'boolean' },
          objects: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => renderSchema(value),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const scope = await resolveScope(exec?.agent, exec?.signal)
      const conn = manager.connection({ database: args?.database, path: args?.path }, scope)
      const filter = typeof args?.table === 'string' ? args.table.trim() : ''
      const includeSql = args?.includeSql === true
      /** Build a case-insensitive matcher from a SQL-LIKE pattern (`%`, `_`, `*`). */
      const matcher = (pattern) => {
        const like = pattern.replaceAll('*', '%')
        if (!/[%_]/.test(like)) return (name) => name === pattern
        const body = [...like]
          .map((char) => {
            if (char === '%') return '.*'
            if (char === '_') return '.'
            return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          })
          .join('')
        const regex = new RegExp(`^${body}$`, 'i')
        return (name) => regex.test(name)
      }
      const matches = filter === '' ? () => true : matcher(filter)
      try {
        const objects = conn.db
          .prepare(
            "select type, name, tbl_name as tableName, sql from sqlite_master " +
              "where type in ('table', 'view') and name not like 'sqlite\\_%' escape '\\' order by name",
          )
          .all()
          .filter((object) => matches(object.name))
        const truncated = objects.length > config.maxTables
        const selected = objects.slice(0, config.maxTables)
        const columnsOf = conn.db.prepare(
          'select name, type, "notnull" as "notNull", dflt_value as "defaultValue", pk as "primaryKey", hidden from pragma_table_xinfo(?)',
        )
        const indexesOf = conn.db.prepare(
          'select name, "unique" as isUnique, origin, partial from pragma_index_list(?)',
        )
        const indexColumns = conn.db.prepare('select name from pragma_index_info(?) order by seqno')
        const foreignKeysOf = conn.db.prepare(
          'select "table" as "table", "from" as "from", "to" as "to", on_update as onUpdate, on_delete as onDelete from pragma_foreign_key_list(?)',
        )
        const triggersOf = conn.db.prepare(
          "select name from sqlite_master where type = 'trigger' and tbl_name = ? order by name",
        )
        return {
          database: conn.name,
          path: conn.resolved.display,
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
              // pragma_table_xinfo: 0 = normal, 1 = hidden (virtual table),
              // 2 = generated VIRTUAL, 3 = generated STORED.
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
            foreignKeys: foreignKeysOf.all(object.name).map((key) => ({
              from: key.from,
              table: key.table,
              to: key.to,
            })),
            triggers: triggersOf.all(object.name).map((trigger) => trigger.name),
          })),
        }
      } catch (error) {
        throw explainSqlError(error, 'sqlite_schema')
      }
    },
  })

  register({
    name: 'sqlite_admin',
    description:
      'Maintain a database: vacuum, analyze, optimize, integrity_check, quick_check, wal_checkpoint, or back it ' +
      'up to a file inside the sandbox (backup requires `target`).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: [
            'vacuum',
            'analyze',
            'optimize',
            'integrity_check',
            'quick_check',
            'wal_checkpoint',
            'backup',
          ],
          description: 'Maintenance operation to run.',
        },
        database: DATABASE_PARAMETER,
        path: PATH_PARAMETER,
        target: {
          type: 'string',
          description:
            'backup only: destination file, relative to the session directory or absolute, inside the sandbox.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'database', 'ok'],
        properties: {
          op: { type: 'string' },
          database: { type: 'string' },
          ok: { type: 'boolean' },
          target: { type: 'string' },
          bytes: { type: 'integer' },
          details: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        let head = `${value.op} @ ${value.database}: ${value.ok ? 'done' : 'not ok'}`
        if (value.target !== undefined) head += `; target ${value.target} (${value.bytes} bytes)`
        const lines = [head]
        if (value.details !== undefined && value.details.length > 0) {
          lines.push(JSON.stringify(value.details))
        }
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      const allowed = new Set([
        'vacuum',
        'analyze',
        'optimize',
        'integrity_check',
        'quick_check',
        'wal_checkpoint',
        'backup',
      ])
      if (!allowed.has(op)) {
        throw new Error(`Unknown op "${op}". Available: ${[...allowed].join(', ')}.`)
      }
      const scope = await resolveScope(exec?.agent, exec?.signal)
      const request = { database: args?.database, path: args?.path }
      if (op === 'backup') {
        if (typeof args?.target !== 'string' || args.target.trim() === '') {
          throw new Error('backup needs `target` with the destination file path.')
        }
        // Validate the destination before opening anything, so an invalid target
        // cannot create the source database as a side effect.
        const target = scope.resolve(args.target)
        if (target.memory) throw new Error('backup cannot target :memory:.')
        const conn = manager.connection(request, scope)
        if (manager.openPaths().includes(target.path.toLowerCase())) {
          throw new Error(
            'Refusing to overwrite a database that is currently open (including the source); choose another target.',
          )
        }
        mkdirSync(dirname(target.path), { recursive: true })
        const bytes = conn.db.serialize()
        writeFileSync(target.path, bytes)
        return { op, database: conn.name, ok: true, target: target.display, bytes: bytes.byteLength }
      }
      const conn = manager.connection(request, scope)
      try {
        if (op === 'vacuum') {
          conn.withAttach(() => conn.db.exec('VACUUM'))
          return { op, database: conn.name, ok: true }
        }
        if (op === 'analyze') {
          conn.db.exec('ANALYZE')
          return { op, database: conn.name, ok: true }
        }
        if (op === 'optimize') {
          conn.db.exec('PRAGMA optimize')
          return { op, database: conn.name, ok: true }
        }
        const statement = conn.db.prepare(
          op === 'integrity_check'
            ? 'PRAGMA integrity_check'
            : op === 'quick_check'
              ? 'PRAGMA quick_check'
              : 'PRAGMA wal_checkpoint(TRUNCATE)',
        )
        const details = statement.all().slice(0, 50).map((row) => encodeRow(row))
        const ok =
          op === 'wal_checkpoint' ||
          details.length === 0 ||
          details.every((row) => Object.values(row).every((value) => value === 'ok'))
        return { op, database: conn.name, ok, details }
      } catch (error) {
        throw explainSqlError(error, op)
      }
    },
  })

  register({
    name: 'sqlite_lifespan_control',
    description:
      'Open a database, create a new one, or close one by its resource id. `open` and `create` return the id that ' +
      '`close` accepts; ids also appear in sqlite_status and in the Web UI resource list. Closing a connection ' +
      'does not change the file, and the next tool call reopens it on demand.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['open', 'create', 'close'],
          description:
            'open starts a connection; create makes a new database file and opens it; close releases one.',
        },
        path: {
          type: 'string',
          description:
            'open/create only: database file, relative to the session directory or absolute, inside the sandbox.',
        },
        id: {
          type: 'string',
          description: 'close only: the resource id an earlier open returned.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'ok'],
        properties: {
          op: { type: 'string' },
          ok: { type: 'boolean' },
          id: { type: 'string' },
          database: { type: 'string' },
          path: { type: 'string' },
          readOnly: { type: 'boolean' },
          memory: { type: 'boolean' },
          alreadyOpen: { type: 'boolean' },
          status: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.op === 'open') {
          const already = value.alreadyOpen ? ' (already open)' : ''
          return text(`opened ${value.database} (${value.path}) as ${value.id}${already}`)
        }
        if (value.op === 'create') {
          return text(`created ${value.path} as ${value.id}`)
        }
        return text(`closed ${value.id}: ${value.status}`)
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      if (op !== 'open' && op !== 'create' && op !== 'close') {
        throw new Error('`op` must be "open", "create" or "close".')
      }
      const scope = await resolveScope(exec?.agent, exec?.signal)
      if (op === 'open' || op === 'create') {
        if (typeof args?.path !== 'string' || args.path.trim() === '') {
          throw new Error(`\`op: "${op}"\` needs \`path\` for the database file.`)
        }
        const conn =
          op === 'create'
            ? manager.create({ path: args.path }, scope)
            : manager.connection({ path: args.path }, scope, { mustExist: true })
        return {
          op,
          ok: true,
          id: conn.id,
          database: conn.name,
          path: conn.resolved.display,
          readOnly: conn.spec.readOnly,
          memory: conn.resolved.memory === true,
          alreadyOpen: op === 'open' ? conn.reused : false,
        }
      }
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (id === '') throw new Error('close needs `id`: the id an earlier open returned.')
      const info = manager.infoForId(id)
      const status = await manager.closeById(id, 'closed with sqlite_lifespan_control')
      return {
        op: 'close',
        ok: true,
        id,
        status,
        ...(info === undefined ? {} : { database: info.database, path: info.path }),
      }
    },
  })
}
