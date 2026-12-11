/**
 * Model-facing tools for the SQL client. Every tool except the lifespan and
 * access tools requires an already-open instance id.
 *
 * @module @qeggs-dev/dsh-sql/lib/tools
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import { InstanceManager } from './instances.js'
import { execScript, importRows, queryRows } from './ops.js'
import { buildCreateTrigger, dropTrigger, listTriggers, setTriggerEnabled } from './triggers.js'
import {
  csvField,
  csvValue,
  encodeValue,
  isPragmaWrite,
  isWriteStatement,
  quoteIdent,
  splitStatements,
  uniqueColumns,
} from './sql.js'

const MAX_TEXT_BYTES = 8 * 1024 * 1024
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024
const DEFAULT_FILE_ROWS = 100_000
const MAX_DESCRIPTION_LENGTH = 500

function text(value) {
  return [{ type: 'text', text: value }]
}

const DESCRIPTION_PARAMETER = {
  type: 'string',
  description: 'One line for the transcript row: the instance/target followed by why this call is needed. It is echoed in the result too.',
}

const INSTANCE_PARAMETER = {
  type: 'string',
  description: 'Instance id returned by sql_lifespan_control with op "open" or "create".',
}

function summaryText(args) {
  return typeof args?.description === 'string' ? args.description.trim() : ''
}

function assertSummary(args) {
  const value = args?.description
  const required = 'description is required: one line naming the instance and why.'
  if (value === undefined || value === null) throw new Error(required)
  if (typeof value !== 'string') throw new Error('description must be a string.')
  if (value.trim() === '') throw new Error(required)
  if (value.trim().length > MAX_DESCRIPTION_LENGTH) throw new Error('description must be at most ' + MAX_DESCRIPTION_LENGTH + ' characters.')
}

function appendSummary(blocks, summary) {
  if (summary === '' || !Array.isArray(blocks)) return blocks
  const copy = blocks.map((block) => ({ ...block }))
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    if (copy[index].type === 'text' && typeof copy[index].text === 'string') {
      copy[index].text = copy[index].text + '\nreason: ' + summary
      return copy
    }
  }
  copy.push({ type: 'text', text: 'reason: ' + summary })
  return copy
}

function readTextFile(resolved) {
  let stats
  try {
    stats = statSync(resolved.path)
  } catch {
    throw new Error('File does not exist: ' + resolved.display)
  }
  if (!stats.isFile()) throw new Error('Not a file: ' + resolved.display)
  if (stats.size > MAX_TEXT_BYTES) throw new Error('File is ' + stats.size + ' bytes, over the ' + MAX_TEXT_BYTES + '-byte limit.')
  return readFileSync(resolved.path, 'utf8').replace(/^\uFEFF/, '')
}

function fileRowLimit(args, config) {
  const requested = args?.maxRows
  if (requested === undefined || requested === null) return Math.min(DEFAULT_FILE_ROWS, config.maxFileRows)
  const parsed = Number(requested)
  if (!Number.isFinite(parsed) || parsed < 1) throw new Error('maxRows must be a positive integer.')
  return Math.min(Math.floor(parsed), config.maxFileRows)
}

function csvDocument(columns, rows) {
  const lines = [columns.map(csvField).join(',')]
  for (const row of rows) lines.push(columns.map((column) => csvField(csvValue(row[column]))).join(','))
  return lines.join('\n') + '\n'
}

/**
 * Register the SQL tools.
 *
 * @param {object} ctx - plugin context.
 * @param {{ config: object, manager: InstanceManager, scopeFor: Function, access: object }} deps - collaborators.
 */
export function registerTools(ctx, { config, manager, scopeFor, access }) {
  const register = (definition) => {
    const execute = definition.execute
    const render = definition.output.render
    const wrapped = {
      ...definition,
      async execute(args, exec) {
        assertSummary(args)
        return execute(args, exec)
      },
      output: {
        ...definition.output,
        render: (args, value) => appendSummary(render(args, value), summaryText(args)),
      },
    }
    return ctx.effect(() => ctx.tools.register(wrapped))
  }

  register({
    name: 'sql_lifespan_control',
    description:
      'Open or close one SQL instance. Choose a driver: SQLite needs a file path, MySQL needs a baseUrl and username, ' +
      'PostgreSQL needs a baseUrl, username and database. Opening asks the user once unless the connection hash is already ' +
      'in the access whitelist; persist it with sql_access after a successful open. Every other tool requires the returned id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op', 'description'],
      properties: {
        op: { type: 'string', enum: ['open', 'create', 'close'], description: 'open connects; create makes a SQLite file and connects; close releases an instance.' },
        driver: { type: 'string', enum: ['sqlite', 'mysql', 'postgresql'], description: 'Driver for open/create.' },
        file: { type: 'string', description: 'SQLite only: database file, relative to the session directory or absolute, inside the sandbox.' },
        baseUrl: { type: 'string', description: 'MySQL/PostgreSQL only: e.g. mysql://host:3306 or postgresql://host:5432.' },
        username: { type: 'string', description: 'MySQL/PostgreSQL only: login name.' },
        database: { type: 'string', description: 'PostgreSQL only: database name.' },
        passwordKey: { type: 'string', description: 'Optional credential key; defaults to SQL_<DRIVER>_<HOST>_PASSWORD.' },
        readOnly: { type: 'boolean', description: 'SQLite only: open the file read-only.' },
        id: { type: 'string', description: 'close only: instance id returned by open/create.' },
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
          driver: { type: 'string' },
          target: { type: 'string' },
          label: { type: 'string' },
          openedAt: { type: 'string' },
          identityHash: { type: 'string' },
          whitelisted: { type: 'boolean' },
          status: { type: 'string' },
        },
      },
      render: (_args, value) => {
        if (value.op === 'close') return text('closed ' + value.id + ': ' + value.status)
        const accessState = value.whitelisted ? 'whitelisted' : 'approved this time'
        const verb = value.op === 'create' ? 'created' : value.op + 'ed'
        return text(verb + ' ' + value.driver + ' ' + value.target + ' as ' + value.id + ' (' + accessState + ')')
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      if (op === 'close') {
        const id = typeof args?.id === 'string' ? args.id.trim() : ''
        if (id === '') throw new Error('close needs id: the instance id returned by open/create.')
        const status = await manager.close(id, 'closed with sql_lifespan_control')
        return { op, ok: true, id, status }
      }
      if (op !== 'open' && op !== 'create') throw new Error('op must be "open", "create" or "close".')
      const driver = typeof args?.driver === 'string' ? args.driver.trim() : ''
      if (!InstanceManager.isDriver(driver)) throw new Error('driver must be "sqlite", "mysql" or "postgresql".')
      const info = await manager.open(
        {
          driver,
          file: args?.file,
          baseUrl: args?.baseUrl,
          username: args?.username,
          database: args?.database,
          passwordKey: args?.passwordKey,
          readOnly: args?.readOnly === true,
          create: op === 'create',
        },
        exec,
      )
      return { op, ok: true, ...info }
    },
  })

  register({
    name: 'sql_access',
    description:
      'Manage the connection access whitelist. op "remember" persists the identity hash of an already-open instance so the next ' +
      'open of the same connection needs no approval; op "list" shows persisted entries; op "forget" removes one by hash.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op', 'description'],
      properties: {
        op: { type: 'string', enum: ['remember', 'list', 'forget'], description: 'Whitelist action.' },
        instance: { type: 'string', description: 'remember only: id of an open instance.' },
        hash: { type: 'string', description: 'forget only: identity hash returned by remember or sql_status.' },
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
          hash: { type: 'string' },
          removed: { type: 'boolean' },
          total: { type: 'integer' },
          entries: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        if (value.op === 'remember') return text('remembered ' + value.hash + ' (' + value.total + ' entries)')
        if (value.op === 'forget') return text((value.removed ? 'forgot ' : 'no such entry: ') + value.hash)
        return text(value.total + ' whitelisted connection(s): ' + JSON.stringify(value.entries))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      if (op === 'remember') {
        const instance = typeof args?.instance === 'string' ? args.instance.trim() : ''
        if (instance === '') throw new Error('remember needs instance: an id from sql_lifespan_control.')
        const entry = manager.get(instance)
        access.remember({
          hash: entry.hash,
          driver: entry.driver,
          target: entry.target,
          addedAt: new Date().toISOString(),
          note: summaryText(args),
        })
        return { op, ok: true, hash: entry.hash, total: access.list().length }
      }
      if (op === 'forget') {
        const hash = typeof args?.hash === 'string' ? args.hash.trim() : ''
        if (hash === '') throw new Error('forget needs hash.')
        const removed = access.forget(hash)
        return { op, ok: true, hash, removed, total: access.list().length }
      }
      if (op === 'list') return { op, ok: true, total: access.list().length, entries: access.list() }
      throw new Error('op must be "remember", "list" or "forget".')
    },
  })

  register({
    name: 'sql_status',
    description:
      'List the SQL instances opened in this plugin (id, driver, target, opened time, whitelist state) plus the access file ' +
      'and result limits. It opens nothing: use sql_lifespan_control to open an instance.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['description'],
      properties: { description: DESCRIPTION_PARAMETER },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instances', 'count', 'accessFile', 'accessCount'],
        properties: {
          instances: { type: 'array', items: { type: 'object', additionalProperties: true } },
          count: { type: 'integer' },
          accessFile: { type: 'string' },
          accessCount: { type: 'integer' },
          limits: { type: 'object', additionalProperties: true },
          drivers: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const lines = ['SQL instances: ' + value.count + '; whitelist: ' + value.accessCount + ' (' + value.accessFile + ')']
        for (const instance of value.instances) {
          lines.push('- ' + instance.id + ': ' + instance.driver + ' ' + instance.target + (instance.whitelisted ? ' [whitelisted]' : ''))
        }
        lines.push('limits: ' + JSON.stringify(value.limits))
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      const instances = manager.list()
      return {
        instances,
        count: instances.length,
        accessFile: access.file,
        accessCount: access.list().length,
        limits: { maxRows: config.maxRows, maxBytes: config.maxBytes, maxTables: config.maxTables, maxFileRows: config.maxFileRows },
        drivers: ['sqlite', 'mysql', 'postgresql'],
      }
    },
  })

  register({
    name: 'sql_query',
    description:
      'Run one read-only query on an open instance and return its columns and rows as JSON. It rejects write statements and ' +
      'accepts a single statement; rows are capped by the plugin limits and the result reports truncation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'sql', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        sql: { type: 'string', description: 'One SELECT/WITH/EXPLAIN/read-only PRAGMA statement. Use ? placeholders for MySQL/SQLite; PostgreSQL converts ? to $n.' },
        params: { description: 'Positional bindings (array). Named objects are SQLite-only.', oneOf: [{ type: 'array', items: { type: 'object' } }, { type: 'object', additionalProperties: true }] },
        maxRows: { type: 'integer', description: 'Rows to return for this call; it can only lower the configured cap.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'driver', 'target', 'columns', 'rows', 'rowCount', 'truncated'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          target: { type: 'string' },
          columns: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          rowCount: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        const head = [value.instance + ' [' + value.driver + '] ' + value.target + ': ' + value.rowCount + ' row(s)']
        if (value.truncated) head.push('truncated: row or byte limit reached')
        head.push('columns: ' + value.columns.join(', '))
        head.push(JSON.stringify(value.rows))
        return text(head.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const sql = String(args?.sql ?? '').trim()
      if (sql === '') throw new Error('sql is empty.')
      const statements = splitStatements(sql)
      if (statements.length === 0) throw new Error('sql contains no statement.')
      if (statements.length > 1) throw new Error('sql_query runs a single statement; use sql_exec for scripts.')
      if (isWriteStatement(statements[0])) throw new Error('sql_query is read-only; use sql_exec for writes.')
      if (isPragmaWrite(statements[0])) throw new Error('sql_query is read-only; PRAGMA assignments belong in sql_exec.')
      const limit = args?.maxRows === undefined ? config.maxRows : Math.min(Math.floor(Number(args.maxRows)), config.maxRows)
      if (!Number.isFinite(limit) || limit < 1) throw new Error('maxRows must be a positive integer.')
      const run = () => queryRows(entry.conn, statements[0], args?.params, { maxRows: limit, maxBytes: config.maxBytes })
      const result = entry.conn.withReadOnly !== undefined ? await entry.conn.withReadOnly(run) : await run()
      return { instance: entry.id, driver: entry.driver, target: entry.target, ...result, rowCount: result.rows.length }
    },
  })

  register({
    name: 'sql_exec',
    description:
      'Run SQL writes or a script on an open instance: DDL, INSERT/UPDATE/DELETE, PRAGMA, and semicolon-separated scripts. ' +
      'A multi-statement script runs in one transaction unless it manages its own; a transaction left open is rolled back and reported.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'sql', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        sql: { type: 'string', description: 'One or more statements, separated by semicolons.' },
        params: { description: 'Bindings for one statement (array, or object for SQLite).', oneOf: [{ type: 'array', items: { type: 'object' } }, { type: 'object', additionalProperties: true }] },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'driver', 'target', 'statements', 'changes'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          target: { type: 'string' },
          statements: { type: 'integer' },
          changes: { type: 'integer' },
          closedOpenTransaction: { type: 'boolean' },
          lastInsertRowid: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
          columns: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'object', additionalProperties: true } },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        const lines = [value.instance + ' [' + value.driver + ']: ' + value.statements + ' statement(s), changes=' + value.changes]
        if (value.closedOpenTransaction) lines.push('note: the script left a transaction open; it was rolled back')
        if (value.lastInsertRowid !== undefined) lines.push('lastInsertRowid=' + value.lastInsertRowid)
        if (value.columns !== undefined) {
          lines.push('columns: ' + value.columns.join(', '))
          lines.push(JSON.stringify(value.rows))
        }
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const sql = String(args?.sql ?? '').trim()
      if (sql === '') throw new Error('sql is empty.')
      const result = await execScript(entry.conn, sql, { config, params: args?.params })
      return { instance: entry.id, driver: entry.driver, target: entry.target, ...result }
    },
  })

  register({
    name: 'sql_schema',
    description: 'Read the schema of an open instance: tables/views with columns, foreign keys, indexes and triggers.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        table: { type: 'string', description: 'Table or view name; % and _ are LIKE wildcards (SQLite). Omit for all objects.' },
        includeSql: { type: 'boolean', description: 'Include the original CREATE statement when the driver provides it.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'driver', 'target', 'objects', 'truncated'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          target: { type: 'string' },
          truncated: { type: 'boolean' },
          objects: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        const lines = [value.instance + ' [' + value.driver + ']: ' + value.objects.length + ' object(s)']
        for (const object of value.objects) {
          lines.push(object.type + ' ' + object.name + ': ' + object.columns.map((column) => column.name + ' ' + column.type).join(', '))
        }
        if (value.truncated) lines.push('truncated: object cap reached')
        lines.push(JSON.stringify(value.objects))
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const result = await entry.conn.schema({ table: args?.table, includeSql: args?.includeSql === true, maxTables: config.maxTables })
      return { instance: entry.id, driver: entry.driver, target: entry.target, ...result }
    },
  })

  register({
    name: 'sql_admin',
    description:
      'Maintenance on an open instance. SQLite supports vacuum, analyze, optimize, integrity_check, quick_check, foreign_key_check, ' +
      'wal_checkpoint and backup (with target); MySQL supports analyze, optimize and integrity_check; PostgreSQL supports vacuum, analyze and optimize.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: {
          type: 'string',
          enum: ['vacuum', 'analyze', 'optimize', 'integrity_check', 'quick_check', 'foreign_key_check', 'wal_checkpoint', 'backup'],
          description: 'Maintenance operation.',
        },
        target: { type: 'string', description: 'SQLite backup only: destination file inside the sandbox.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'driver', 'op', 'ok'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          op: { type: 'string' },
          ok: { type: 'boolean' },
          target: { type: 'string' },
          bytes: { type: 'integer' },
          details: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        let head = value.op + ' @ ' + value.instance + ' [' + value.driver + ']: ' + (value.ok ? 'done' : 'not ok')
        if (value.target !== undefined) head += '; target ' + value.target + ' (' + value.bytes + ' bytes)'
        const lines = [head]
        if (value.details !== undefined) lines.push(JSON.stringify(value.details))
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const entry = manager.get(args?.instance)
      const op = String(args?.op ?? '').trim()
      const capabilities = entry.conn.capabilities
      const map = {
        vacuum: 'vacuum', analyze: 'analyze', optimize: 'optimize', integrity_check: 'integrityCheck',
        quick_check: 'integrityCheck', foreign_key_check: 'foreignKeyCheck', wal_checkpoint: 'walCheckpoint', backup: 'backup',
      }
      if (map[op] === undefined) throw new Error('Unknown op "' + op + '".')
      if (capabilities[map[op]] !== true) throw new Error('op "' + op + '" is not supported for ' + entry.driver + '.')
      if (op === 'backup') {
        if (typeof args?.target !== 'string' || args.target.trim() === '') throw new Error('backup needs target.')
        const scope = await scopeFor(exec?.agent, exec?.signal)
        const target = scope.resolve(args.target)
        if (target.memory) throw new Error('backup cannot target :memory:.')
        for (const open of manager.list()) {
          if (open.driver === 'sqlite' && typeof open.rawTarget === 'string' && open.rawTarget.toLowerCase() === target.path.toLowerCase()) {
            throw new Error('backup target is already open as ' + open.id + '; close it first.')
          }
        }
        const result = await entry.conn.admin('backup', {})
        mkdirSync(dirname(target.path), { recursive: true })
        writeFileSync(target.path, Buffer.from(result.bytes))
        return { instance: entry.id, driver: entry.driver, op, ok: true, target: target.display, bytes: result.bytes.byteLength }
      }
      const result = await entry.conn.admin(op, {})
      return { instance: entry.id, driver: entry.driver, op, ...result }
    },
  })

  register({
    name: 'sql_script',
    description:
      'File operations on an open instance: apply a .sql script, dump SQLite schema/data to a .sql file, export a query to CSV/JSON, ' +
      'or import a JSON array into a table.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'file', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: { type: 'string', enum: ['apply', 'dump', 'export', 'import'], description: 'File operation.' },
        file: { type: 'string', description: 'Input or output file inside the sandbox.' },
        include: { type: 'string', enum: ['schema', 'data', 'all'], description: 'dump only: what to write. Defaults to schema.' },
        sql: { type: 'string', description: 'export only: one SELECT statement.' },
        format: { type: 'string', enum: ['csv', 'json'], description: 'export only: defaults to the file extension.' },
        table: { type: 'string', description: 'import only: destination table.' },
        maxRows: { type: 'integer', description: 'export/import only: row cap.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'op', 'ok', 'file'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          op: { type: 'string' },
          ok: { type: 'boolean' },
          file: { type: 'string' },
          include: { type: 'string' },
          format: { type: 'string' },
          table: { type: 'string' },
          statements: { type: 'integer' },
          changes: { type: 'integer' },
          tables: { type: 'integer' },
          rows: { type: 'integer' },
          bytes: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => {
        const lines = [value.op + ' @ ' + value.instance + ': ' + value.file]
        if (value.rows !== undefined) lines.push('rows=' + value.rows)
        if (value.bytes !== undefined) lines.push('bytes=' + value.bytes)
        if (value.truncated) lines.push('truncated: row cap reached')
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const entry = manager.get(args?.instance)
      const op = String(args?.op ?? '').trim()
      const fileArg = typeof args?.file === 'string' ? args.file.trim() : ''
      if (fileArg === '') throw new Error('file is required.')
      const scope = await scopeFor(exec?.agent, exec?.signal)
      const target = scope.resolve(fileArg)
      if (target.memory) throw new Error('file must be a file path, not :memory:.')

      if (op === 'apply') {
        const content = readTextFile(target)
        const result = await execScript(entry.conn, content, { config })
        return { instance: entry.id, driver: entry.driver, op, ok: true, file: target.display, ...result }
      }
      if (op === 'dump') {
        if (entry.conn.capabilities.dump !== true) throw new Error('SQL dump is only supported for SQLite instances.')
        const include = ['schema', 'data', 'all'].includes(args?.include) ? args.include : 'schema'
        const dump = entry.conn.dump(include)
        mkdirSync(dirname(target.path), { recursive: true })
        writeFileSync(target.path, dump.text, 'utf8')
        return { instance: entry.id, driver: entry.driver, op, ok: true, file: target.display, include, tables: dump.tables, rows: dump.rows, bytes: dump.bytes }
      }
      if (op === 'export') {
        const sql = String(args?.sql ?? '').trim()
        if (sql === '') throw new Error('export needs sql.')
        const statements = splitStatements(sql)
        if (statements.length !== 1) throw new Error('export runs a single SELECT statement.')
        const limit = fileRowLimit(args, config)
        const result = await queryRows(entry.conn, statements[0], undefined, { maxRows: limit, maxBytes: MAX_OUTPUT_BYTES })
        const format = args?.format ?? (extname(target.path).toLowerCase() === '.json' ? 'json' : 'csv')
        if (format !== 'csv' && format !== 'json') throw new Error('format must be "csv" or "json".')
        const rows = result.rows.map((row) => {
          const encoded = {}
          for (const [key, value] of Object.entries(row)) encoded[key] = encodeValue(value)
          return encoded
        })
        const textOut = format === 'csv'
          ? csvDocument(uniqueColumns(result.columns), rows)
          : JSON.stringify(rows)
        if (Buffer.byteLength(textOut) > MAX_OUTPUT_BYTES) throw new Error('The export exceeds the ' + MAX_OUTPUT_BYTES + '-byte limit.')
        mkdirSync(dirname(target.path), { recursive: true })
        writeFileSync(target.path, textOut, 'utf8')
        return { instance: entry.id, driver: entry.driver, op, ok: true, file: target.display, format, rows: rows.length, bytes: Buffer.byteLength(textOut), truncated: result.truncated === true || rows.length >= limit }
      }
      if (op === 'import') {
        const table = String(args?.table ?? '').trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error('import needs table (a simple table name).')
        const content = readTextFile(target)
        let parsed
        try {
          parsed = JSON.parse(content)
        } catch (error) {
          throw new Error('The import file is not valid JSON: ' + (error instanceof Error ? error.message : String(error)))
        }
        if (!Array.isArray(parsed)) throw new Error('The import file must contain a JSON array of objects.')
        const limit = fileRowLimit(args, config)
        const result = await importRows(entry.conn, table, parsed, {
          maxRows: limit,
          quoteIdent: (name) => quoteIdent(name, entry.driver),
        })
        return { instance: entry.id, driver: entry.driver, op, ok: true, file: target.display, table, rows: result.rows }
      }
      throw new Error('op must be "apply", "dump", "export" or "import".')
    },
  })

  register({
    name: 'sql_trigger',
    description:
      'Manage triggers on an open instance: list trigger details (timing, events, body), create one from a validated definition, ' +
      'drop one, and enable/disable it (PostgreSQL only). SQLite and MySQL create bodies inline; PostgreSQL executes an existing function.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: { type: 'string', enum: ['list', 'create', 'drop', 'enable', 'disable'], description: 'Trigger operation.' },
        table: { type: 'string', description: 'Table (or view) the trigger belongs to. Required for create and PostgreSQL drop/enable/disable; optional filter for list.' },
        name: { type: 'string', description: 'Trigger name. Required for create/drop/enable/disable.' },
        timing: { type: 'string', enum: ['before', 'after', 'instead_of'], description: 'create only: when the trigger fires. Defaults to before.' },
        events: { type: 'array', items: { type: 'string', enum: ['insert', 'update', 'delete'] }, description: 'create only: at least one event.' },
        body: { type: 'string', description: 'create only, SQLite/MySQL: trigger body statements; SQLite is wrapped in BEGIN...END.' },
        function: { type: 'string', description: 'create only, PostgreSQL: existing trigger function name (optionally schema-qualified).' },
        when: { type: 'string', description: 'create only: optional WHEN condition (MySQL does not support one).' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'driver', 'op', 'ok'],
        properties: {
          instance: { type: 'string' },
          driver: { type: 'string' },
          op: { type: 'string' },
          ok: { type: 'boolean' },
          sql: { type: 'string' },
          name: { type: 'string' },
          table: { type: 'string' },
          triggers: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => {
        if (value.op === 'list') {
          const lines = [value.instance + ' [' + value.driver + ']: ' + value.triggers.length + ' trigger(s)']
          for (const trigger of value.triggers) {
            lines.push('- ' + trigger.name + ' on ' + trigger.table + ' (' + trigger.timing + ' ' + trigger.events.join('/') + ')')
          }
          lines.push(JSON.stringify(value.triggers))
          return text(lines.join('\n'))
        }
        const lines = [value.op + ' ' + (value.name ?? '') + ' @ ' + value.instance + ' [' + value.driver + ']: ' + (value.ok ? 'done' : 'not ok')]
        if (value.sql !== undefined) lines.push(value.sql)
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const op = String(args?.op ?? '').trim()
      if (op === 'list') {
        const triggers = await listTriggers(entry.conn, entry.driver, args?.table)
        return { instance: entry.id, driver: entry.driver, op, ok: true, triggers }
      }
      if (op === 'create') {
        const sql = buildCreateTrigger({
          driver: entry.driver,
          name: args?.name,
          table: args?.table,
          timing: args?.timing,
          events: args?.events,
          body: args?.body,
          functionName: args?.function,
          when: args?.when,
        })
        await entry.conn.run(sql)
        return { instance: entry.id, driver: entry.driver, op, ok: true, sql, name: String(args?.name), table: String(args?.table) }
      }
      if (op === 'drop') {
        await dropTrigger(entry.conn, entry.driver, { name: args?.name, table: args?.table })
        return {
          instance: entry.id,
          driver: entry.driver,
          op,
          ok: true,
          name: String(args?.name),
          ...(args?.table === undefined ? {} : { table: String(args.table) }),
        }
      }
      if (op === 'enable' || op === 'disable') {
        if (entry.driver !== 'postgresql') throw new Error('enable/disable is only supported for PostgreSQL.')
        await setTriggerEnabled(entry.conn, entry.driver, { name: args?.name, table: args?.table, enabled: op === 'enable' })
        return { instance: entry.id, driver: entry.driver, op, ok: true, name: String(args?.name), table: String(args?.table) }
      }
      throw new Error('op must be "list", "create", "drop", "enable" or "disable".')
    },
  })
}
