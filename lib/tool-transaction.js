/**
 * sql_transaction tool registration: cross-call transactions and savepoints on
 * one open instance.
 *
 * @module @qeggs-dev/dsh-sql/lib/tool-transaction
 */

import { DESCRIPTION_PARAMETER, INSTANCE_PARAMETER, text } from './tool-kit.js'
import {
  beginTransaction,
  commitTransaction,
  createSavepoint,
  releaseSavepoint,
  rollbackToSavepoint,
  rollbackTransaction,
  transactionState,
} from './transaction.js'

const OPS = ['begin', 'commit', 'rollback', 'savepoint', 'rollback_to', 'release']

/**
 * Register sql_transaction.
 *
 * @param {Function} register - registrar from tool-kit.
 * @param {{ config: object, manager: object }} deps - collaborators.
 */
export function registerTransactionTool(register, { manager }) {
  register({
    name: 'sql_transaction',
    description:
      'Manage a transaction that stays open across several calls on one open instance: begin, commit, rollback, and savepoints ' +
      '(savepoint, rollback_to, release). The transaction belongs to that connection until it is committed or rolled back; ' +
      'closing the instance disconnects and the server rolls it back.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['instance', 'op', 'description'],
      properties: {
        instance: INSTANCE_PARAMETER,
        op: {
          type: 'string',
          enum: OPS,
          description: 'begin starts a transaction; commit and rollback end it; savepoint, rollback_to and release manage savepoints inside it.',
        },
        name: {
          type: 'string',
          description: 'savepoint, rollback_to and release only: a simple identifier matching ^[A-Za-z_][A-Za-z0-9_]*$, such as sp1.',
        },
        description: DESCRIPTION_PARAMETER,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'instance', 'driver', 'ok', 'active', 'savepoints'],
        properties: {
          op: { type: 'string' },
          instance: { type: 'string' },
          driver: { type: 'string' },
          ok: { type: 'boolean' },
          active: { type: 'boolean' },
          savepoints: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const lines = [value.op + ' ' + value.instance + ' [' + value.driver + ']: ' + (value.active ? 'transaction active' : 'no transaction')]
        if (value.savepoints.length > 0) lines.push('savepoints: ' + value.savepoints.join(', '))
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const entry = manager.get(args?.instance)
      const op = typeof args?.op === 'string' ? args.op.trim() : ''
      if (op === 'begin') await beginTransaction(entry.conn)
      else if (op === 'commit') await commitTransaction(entry.conn)
      else if (op === 'rollback') await rollbackTransaction(entry.conn)
      else if (op === 'savepoint') await createSavepoint(entry.conn, args?.name)
      else if (op === 'rollback_to') await rollbackToSavepoint(entry.conn, args?.name)
      else if (op === 'release') await releaseSavepoint(entry.conn, args?.name, entry.driver)
      else throw new Error('op must be "begin", "commit", "rollback", "savepoint", "rollback_to" or "release".')
      const state = transactionState(entry.conn)
      return { op, instance: entry.id, driver: entry.driver, ok: true, active: state.active, savepoints: [...state.savepoints] }
    },
  })
}
