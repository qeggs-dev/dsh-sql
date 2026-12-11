/**
 * @qeggs-dev/dsh-sql - one SQL client for SQLite, MySQL and PostgreSQL.
 *
 * Every connection is opened explicitly through sql_lifespan_control and gets
 * an instance id; every other tool requires that id. Opening is gated by an
 * approval card unless the connection identity hash is already in the access
 * whitelist, which sql_access persists after a successful open.
 *
 * SQLite keeps the previous confinement: the path policy only accepts files
 * inside the session directory (or the sandbox's additional writable roots),
 * and each connection carries an authorizer that denies ATTACH (which also
 * covers VACUUM INTO), dangerous pragmas and file-reading functions.
 *
 * @module @qeggs-dev/dsh-sql
 */

import { createAccessStore, defaultAccessFile } from './lib/access.js'
import { registerAccessRoutes } from './lib/access-routes.js'
import { normalizeConfig } from './lib/config.js'
import { InstanceManager } from './lib/instances.js'
import { createScope } from './lib/paths.js'
import { createSettingsStore, defaultSettingsFile } from './lib/settings-store.js'
import { registerTools } from './lib/tools.js'

export const name = 'sql'
export const inject = ['tools']

function lookup(ctx, key) {
  try {
    return ctx.get(key)
  } catch {
    return undefined
  }
}

export function apply(ctx, rawConfig = {}) {
  // Persisted Settings-page values are merged over the bundle row, so the
  // running plugin picks them up on a save without a restart.
  const settingsStore = createSettingsStore(defaultSettingsFile())
  const config = normalizeConfig({ ...rawConfig, ...settingsStore.read() })
  for (const issue of config.issues) console.warn('[sql] ' + issue)

  const sandbox = lookup(ctx, 'sandboxPolicy')
  const workingDirectory = lookup(ctx, 'workingDirectory')
  const fallbackRoot =
    (typeof sandbox?.workspaceRoot === 'string' && sandbox.workspaceRoot !== '' ? sandbox.workspaceRoot : undefined) ??
    (typeof workingDirectory?.defaultDirectory === 'string' ? workingDirectory.defaultDirectory : undefined) ??
    process.cwd()
  const additionalRoots = Array.isArray(sandbox?.additionalWritableRoots)
    ? sandbox.additionalWritableRoots.filter((entry) => typeof entry === 'string')
    : []

  async function scopeFor(agent, signal) {
    let baseDir =
      typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd !== ''
        ? agent.session.header.cwd
        : undefined
    if (baseDir === undefined && agent !== undefined && typeof workingDirectory?.ensure === 'function') {
      try {
        baseDir = await workingDirectory.ensure(agent, signal)
      } catch {
        baseDir = undefined
      }
    }
    if (typeof baseDir !== 'string' || baseDir === '') baseDir = fallbackRoot
    const sessionId =
      typeof agent?.session?.header?.id === 'string'
        ? agent.session.header.id
        : typeof agent?.id === 'string'
          ? agent.id
          : undefined
    return createScope({
      baseDir,
      additionalRoots,
      allowOutside: config.allowOutsideWorkspace,
      sessionId,
    })
  }

  const access = createAccessStore(defaultAccessFile())
  ctx.inject(['webServer'], (scope) => {
    registerAccessRoutes(scope, { ctx, access, settingsStore, config, rawConfig })
  })
  const manager = new InstanceManager({ config, ctx, access, scopeFor })
  ctx.effect(() => () => {
    void manager.closeAll()
  })
  registerTools(ctx, { config, manager, scopeFor, access })
}

export { normalizeConfig }
