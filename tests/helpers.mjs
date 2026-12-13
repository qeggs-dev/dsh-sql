/**
 * Test harness: a temporary workspace, a fake approval service, and the real
 * tool definitions registered against a captured tools map.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAccessStore } from '../lib/access.js'
import { normalizeConfig } from '../lib/config.js'
import { InstanceManager } from '../lib/instances.js'
import { createScope } from '../lib/paths.js'
import { registerTools } from '../lib/tools.js'

/**
 * Assert a tool result is lossless JSON, the way DSH 0.3.0 snapshots tool
 * output: `undefined` must never survive, not even as an object property or an
 * array hole. The 0.2.x host silently dropped it in `JSON.stringify`, which is
 * why this only shows up after the upgrade.
 *
 * @param {unknown} value - tool result.
 * @param {string} [path] - where the value sits, for the failure message.
 * @param {WeakSet<object>} [seen] - cycle guard.
 */
export function assertLosslessJson(value, path = '$', seen = new WeakSet()) {
  if (value === undefined) assert.fail(path + ': undefined is not lossless JSON')
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLosslessJson(item, path + '[' + index + ']', seen))
    return
  }
  for (const [key, item] of Object.entries(value)) assertLosslessJson(item, path + '.' + key, seen)
}

export function createHarness(options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sql-test-'))
  const config = normalizeConfig(options.config ?? {})
  const access = createAccessStore(options.accessFile ?? join(root, 'access.json'))
  const definitions = new Map()
  const approvals = []
  let decision = options.approval ?? 'allowed-once'

  const ctx = {
    get(key) {
      if (key === 'approval') {
        return {
          request: async (request) => {
            approvals.push(request)
            return decision
          },
        }
      }
      return undefined
    },
    effect(fn) {
      return fn()
    },
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return { dispose() {} }
      },
    },
  }

  const scopeFor = async () => createScope({ baseDir: root })
  const manager = new InstanceManager({ config, ctx, access, scopeFor })
  registerTools(ctx, { config, manager, scopeFor, access })

  const exec = { agent: { session: { header: { cwd: root, id: 'session-test' } } } }

  async function call(name, args) {
    const definition = definitions.get(name)
    if (definition === undefined) throw new Error('No such tool: ' + name)
    const value = await definition.execute(args, exec)
    assertLosslessJson(value, name)
    return { value, blocks: definition.output.render(args, value) }
  }

  async function open(overrides = {}) {
    const result = await call('sql_lifespan_control', {
      op: 'create',
      driver: 'sqlite',
      file: 'test.db',
      description: 'test database',
      ...overrides,
    })
    return result.value
  }

  function setApproval(value) {
    decision = value
  }

  function cleanup() {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  return { root, config, access, manager, approvals, exec, call, open, setApproval, cleanup, definitions }
}
