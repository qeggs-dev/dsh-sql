/**
 * sql_routine tool registration: manage PostgreSQL functions and procedures.
 *
 * The tool is registered for every driver so a non-PostgreSQL instance gets a
 * clear "only supported for PostgreSQL" error instead of a missing tool. `list`
 * is a read-only call and is safe to run beside other calls; `create` and
 * `drop` change the schema, so only those are not concurrency-safe.
 *
 * @module @qeggs-dev/dsh-sql/lib/tool-routine
 */

import { execScript } from './ops.js'
import { assertRoutineName, buildCreateRoutine, buildDropRoutine, listRoutines } from './routines.js'
import { DESCRIPTION_PARAMETER, INSTANCE_PARAMETER, text } from './tool-kit.js'

/**
 * Register sql_routine.
 *
 * @param {Function} register - registrar from tool-kit.
 * @param {{ manager: object }} deps - collaborators (manager resolves instance ids).
 */
export function registerRoutineTool(register, { manager, config }) {
  register({
    name: 'sql_routine',
    description:
      'Manage routines (functions and procedures) on an open PostgreSQL instance: list them with identity arguments, return ' +
      'types and language, create or replace a function from a trusted SQL body, or drop a function by name and identity ' +
      'arguments. PostgreSQL only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: { type: 'string', enum: ['list', 'create', 'drop', 'raw'], description: 'Routine operation; raw runs the SQL in `sql` on any driver.' },
        name: { type: 'string', description: 'Routine name, optionally schema-qualified as schema.name. Required for create and drop.' },
        arguments: {
          type: 'string',
          description: 'create/drop: the identity argument list without parentheses, e.g. "a integer, b integer". Defaults to empty.',
        },
        returns: { type: 'string', description: 'create only: the return type. Defaults to void.' },
        language: { type: 'string', description: 'create only: the implementation language. Defaults to plpgsql.' },
        body: { type: 'string', description: 'create only: the function body, inserted verbatim between $$ delimiters as trusted SQL.' },
        replace: { type: 'boolean', description: 'create only: use CREATE OR REPLACE. Defaults to true.' },
        ifExists: { type: 'boolean', description: 'drop only: include IF EXISTS. Defaults to true.' },
        sql: { type: 'string', description: 'raw only: the exact SQL text to run; structured fields are ignored.' },
        kind: {
          type: 'string',
          enum: ['function', 'procedure', 'routine'],
          description: 'drop only: which object to drop. Defaults to function; use procedure for a procedure.',
        },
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
          routines: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                name: { type: 'string' },
                kind: { type: 'string' },
                arguments: { type: 'string' },
                returns: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                language: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        if (value.op === 'list') {
          const lines = [value.instance + ' [' + value.driver + ']: ' + value.routines.length + ' routine(s)']
          for (const routine of value.routines) {
            let line = '- ' + routine.kind + ' ' + routine.name + '(' + routine.arguments + ')'
            if (routine.returns !== null && routine.returns !== undefined) line += ' returns ' + routine.returns
            lines.push(line + ' [' + routine.language + ']')
          }
          lines.push(JSON.stringify(value.routines))
          return text(lines.join('\n'))
        }
        const lines = [value.op + ' ' + (value.name ?? '') + ' @ ' + value.instance + ' [' + value.driver + ']: ' + (value.ok ? 'done' : 'not ok')]
        if (value.sql !== undefined) lines.push(value.sql)
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: (args) => args?.op === 'list',
    async execute(args) {
      const entry = manager.get(args?.instance)
      const op = String(args?.op ?? '').trim()
      if (op === 'raw') {
        const sql = String(args?.sql ?? '').trim()
        if (sql === '') throw new Error('raw needs sql: the exact SQL text to run.')
        await execScript(entry.conn, sql, { config })
        return { op, instance: entry.id, driver: entry.driver, ok: true, sql }
      }
      if (entry.driver !== 'postgresql') throw new Error('sql_routine is only supported for PostgreSQL.')

      if (op === 'list') {
        const routines = await listRoutines(entry.conn)
        return { instance: entry.id, driver: entry.driver, op, ok: true, routines }
      }
      if (op === 'create') {
        const sql = buildCreateRoutine({
          name: args?.name,
          arguments: args?.arguments,
          returns: args?.returns,
          language: args?.language,
          body: args?.body,
          replace: args?.replace,
        })
        await entry.conn.run(sql)
        return { instance: entry.id, driver: entry.driver, op, ok: true, sql, name: assertRoutineName(args?.name) }
      }
      if (op === 'drop') {
        const sql = buildDropRoutine({
          name: args?.name,
          arguments: args?.arguments,
          ifExists: args?.ifExists,
          kind: args?.kind,
        })
        await entry.conn.run(sql)
        return { instance: entry.id, driver: entry.driver, op, ok: true, sql, name: assertRoutineName(args?.name) }
      }
      throw new Error('op must be "list", "create", "drop" or "raw".')
    },
  })
}
