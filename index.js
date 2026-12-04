/**
 * `@qeggs-dev/dsh-sqlite` — SQLite tools for the agent, confined to the sandbox.
 *
 * The plugin exposes five tools (`sqlite_status`, `sqlite_query`,
 * `sqlite_exec`, `sqlite_schema`, `sqlite_admin`) over one or more database
 * files named in the row config. Relative paths follow the calling Session's
 * working directory, so the same configured name means the right file in every
 * workspace.
 *
 * Two layers keep that from becoming a way out of the sandbox:
 *
 * 1. the path policy only accepts database paths inside the session directory
 *    (or the sandbox's additional writable roots) unless the row opts out;
 * 2. each connection carries a SQLite authorizer that denies `ATTACH`
 *    (which also covers `VACUUM INTO`), dangerous pragmas and file-reading
 *    functions, so a statement cannot reach a second file.
 *
 * @module @qeggs-dev/dsh-sqlite
 */

import { DatabaseManager } from './lib/database.js'
import { normalizeConfig } from './lib/config.js'
import { createScope } from './lib/paths.js'
import { registerTools } from './lib/tools.js'

export const name = 'sqlite'
export const inject = ['tools']

/**
 * Read an optional service without failing activation when it is absent.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {string} key - service name.
 * @returns {any} the service, or undefined.
 */
function lookup(ctx, key) {
  try {
    return ctx.get(key)
  } catch {
    return undefined
  }
}

/**
 * Register the tools and the connections they share.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {object} [rawConfig] - the row's config.
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  for (const issue of config.issues) console.warn(`[sqlite] ${issue}`)
  const sandbox = lookup(ctx, 'sandboxPolicy')
  const workingDirectory = lookup(ctx, 'workingDirectory')
  const fallbackRoot =
    (typeof sandbox?.workspaceRoot === 'string' && sandbox.workspaceRoot !== ''
      ? sandbox.workspaceRoot
      : undefined) ??
    (typeof workingDirectory?.defaultDirectory === 'string'
      ? workingDirectory.defaultDirectory
      : undefined) ??
    process.cwd()
  const additionalRoots = Array.isArray(sandbox?.additionalWritableRoots)
    ? sandbox.additionalWritableRoots.filter((entry) => typeof entry === 'string')
    : []

  /**
   * Build the path scope for one tool call from the calling Agent's directory.
   *
   * The session workspace is `agent.session.header.cwd`, the same source the
   * Host's own file tools use; the working-directory service is a fallback for
   * callers whose Agent object is not the full runtime object.
   *
   * @param {unknown} agent - the calling Agent, when the Host provides one.
   * @param {AbortSignal | undefined} signal - cancellation for the directory check.
   * @returns {Promise<ReturnType<typeof createScope>>} the call scope.
   */
  async function resolveScope(agent, signal) {
    let baseDir =
      typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd !== ''
        ? agent.session.header.cwd
        : undefined
    if (baseDir === undefined && agent !== undefined && typeof workingDirectory?.ensure === 'function') {
      try {
        baseDir = await workingDirectory.ensure(agent, signal)
      } catch {
        // The Session directory disappeared and could not be recovered; the
        // deployment fallback below still keeps the database inside the app.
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

  const manager = new DatabaseManager({
    config,
    // Resolved per open: the service may arrive after this plugin, and the
    // plugin must still work in a profile without backend-resource.
    resources: () => lookup(ctx, 'backendResources'),
  })
  ctx.effect(() => () => manager.closeAll())
  registerTools(ctx, { config, manager, resolveScope })
}

export { normalizeConfig }
