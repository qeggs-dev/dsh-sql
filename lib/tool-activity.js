/**
 * sql_activity tool registration: inspect and end server-side sessions on one
 * open instance.
 *
 * MySQL reads `information_schema.processlist`, PostgreSQL reads
 * `pg_stat_activity`, and SQLite has no server sessions at all: `list` returns
 * one informational row and `kill` refuses with a clear error.
 *
 * @module @qeggs-dev/dsh-sql/lib/tool-activity
 */

import { DESCRIPTION_PARAMETER, INSTANCE_PARAMETER, text } from './tool-kit.js'

const MYSQL_PROCESSLIST =
  'select id, user, host, db, command, time, state, info from information_schema.processlist order by id'
const POSTGRES_ACTIVITY =
  'select pid, usename, datname, state, wait_event_type, wait_event, query_start, left(query, 300) as query ' +
  "from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() order by pid"

/** Longest `info` text kept from MySQL's processlist. */
const MAX_INFO_CHARS = 300

/** Cap one long `info` cell so a process list cannot flood the result. */
function capInfo(row) {
  if (row === null || typeof row !== 'object') return row
  if (typeof row.info !== 'string' || row.info.length <= MAX_INFO_CHARS) return row
  return { ...row, info: row.info.slice(0, MAX_INFO_CHARS) }
}

/** Convert driver values (pg returns Date for timestamps) to lossless JSON. */
function jsonRow(row) {
  const encoded = {}
  for (const [key, value] of Object.entries(row)) {
    encoded[key] = value instanceof Date ? value.toISOString() : value
  }
  return encoded
}

/**
 * Parse a server session id: a positive integer, given as a number or a
 * numeric string. The value is never interpolated as raw text.
 *
 * @param {unknown} value - `id` argument.
 * @returns {number} the positive integer.
 */
function positiveInteger(value) {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('id must be a positive integer: the server session/process id returned by op "list".')
  }
  return parsed
}

/**
 * List the server sessions of one open instance.
 *
 * @param {object} entry - open instance from the manager.
 * @returns {Promise<object[]>} one row per session (SQLite: one informational row).
 */
async function listSessions(entry) {
  if (entry.driver === 'sqlite') {
    return [{ id: 'local', driver: 'sqlite', note: 'SQLite has no server-side sessions' }]
  }
  if (entry.driver === 'mysql') {
    const result = await entry.conn.run(MYSQL_PROCESSLIST)
    return result.rows.map((row) => jsonRow(capInfo(row)))
  }
  if (entry.driver === 'postgresql') {
    const result = await entry.conn.run(POSTGRES_ACTIVITY)
    return result.rows.map(jsonRow)
  }
  throw new Error('op "list" is not supported for ' + entry.driver + '.')
}

/**
 * End one server session.
 *
 * MySQL runs `KILL <id>` on a validated integer. PostgreSQL calls
 * `pg_cancel_backend` (or `pg_terminate_backend` with `terminate: true`)
 * through a `?` placeholder. SQLite has nothing to kill.
 *
 * @param {object} entry - open instance from the manager.
 * @param {object} args - tool arguments.
 * @returns {Promise<{ ok: boolean, killed: boolean, id: number }>} outcome.
 */
async function killSession(entry, args) {
  if (entry.driver === 'sqlite') {
    throw new Error('kill is not supported for SQLite: SQLite has no server-side sessions to cancel.')
  }
  if (args?.id === undefined || args?.id === null || String(args.id).trim() === '') {
    throw new Error('kill needs id: the server session id returned by op "list".')
  }
  const id = positiveInteger(args?.id)
  if (entry.driver === 'mysql') {
    await entry.conn.run('KILL ' + String(id))
    return { ok: true, killed: true, id }
  }
  if (entry.driver === 'postgresql') {
    const terminate = args?.terminate === true
    const fn = terminate ? 'pg_terminate_backend' : 'pg_cancel_backend'
    const result = await entry.conn.run('select ' + fn + '(?)', [id])
    const row = result.rows[0]
    const killed = row !== undefined && row[fn] === true
    return { ok: true, killed, id }
  }
  throw new Error('kill is not supported for ' + entry.driver + '.')
}

/**
 * Register sql_activity.
 *
 * @param {Function} register - registrar from tool-kit.
 * @param {{ config: object, manager: object, scopeFor: Function, access: object }} deps - collaborators.
 */
export function registerActivityTool(register, { manager }) {
  register({
    name: 'sql_activity',
    description:
      'Inspect or end server-side sessions on an open instance. op "list" reads MySQL information_schema.processlist ' +
      'or PostgreSQL pg_stat_activity; SQLite has no server sessions and returns one informational row. op "kill" ends ' +
      'one session by id: MySQL runs KILL, PostgreSQL calls pg_cancel_backend (pg_terminate_backend when terminate is ' +
      'true), SQLite refuses.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: { type: 'string', enum: ['list', 'kill'], description: 'Session action.' },
        id: {
          description: 'kill only: server session/process id from op "list" (MySQL connection id, PostgreSQL backend PID).',
          oneOf: [{ type: 'integer' }, { type: 'string' }],
        },
        terminate: { type: 'boolean', description: 'kill only, PostgreSQL: pg_terminate_backend instead of pg_cancel_backend.' },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'instance', 'driver', 'ok'],
        properties: {
          op: { type: 'string' },
          instance: { type: 'string' },
          driver: { type: 'string' },
          ok: { type: 'boolean' },
          processes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          killed: { type: 'boolean' },
          id: { oneOf: [{ type: 'integer' }, { type: 'string' }] },
        },
      },
      render: (_args, value) => {
        if (value.op === 'kill') {
          const outcome = value.killed === true ? 'session ended' : 'kill request accepted but the server reported no session ended'
          return text('kill ' + String(value.id) + ' @ ' + value.instance + ' [' + value.driver + ']: ' + outcome)
        }
        const lines = [value.instance + ' [' + value.driver + ']: ' + value.processes.length + ' server session(s)']
        if (value.processes.length > 0) lines.push(JSON.stringify(value.processes))
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: (args) => args?.op === 'list',
    async execute(args) {
      const entry = manager.get(args?.instance)
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      if (op === 'list') {
        const processes = await listSessions(entry)
        return { op, instance: entry.id, driver: entry.driver, ok: true, processes }
      }
      if (op === 'kill') {
        const result = await killSession(entry, args)
        return { op, instance: entry.id, driver: entry.driver, ...result }
      }
      throw new Error('op must be "list" or "kill".')
    },
  })
}
