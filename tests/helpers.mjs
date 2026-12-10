/**
 * Test harness: a temporary workspace, a fake approval service, and the real
 * tool definitions registered against a captured tools map.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAccessStore } from '../lib/access.js'
import { normalizeConfig } from '../lib/config.js'
import { InstanceManager } from '../lib/instances.js'
import { createScope } from '../lib/paths.js'
import { registerTools } from '../lib/tools.js'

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
