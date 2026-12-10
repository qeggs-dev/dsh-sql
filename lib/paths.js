/**
 * SQLite database-file path policy.
 *
 * The plugin runs in the Host process, which the OS lets write anywhere the
 * user can, so the sandbox is enforced here: a SQLite path is only accepted
 * when it resolves inside the session working directory (or one of the
 * sandbox's additional writable roots), unless the row explicitly opts out.
 *
 * A scope is built per tool call, because a Session's working directory can
 * change while the plugin stays loaded. Symlinks and junctions are checked by
 * resolving the deepest existing ancestor, because a database file usually does
 * not exist yet.
 *
 * @module @qeggs-dev/dsh-sql/lib/paths
 */

import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** `true` when `candidate` is `root` itself or lives below it. */
export function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function realpathOrUndefined(target) {
  try {
    return realpathSync.native(target)
  } catch {
    return undefined
  }
}

function realAncestor(target) {
  let current = target
  for (;;) {
    const real = realpathOrUndefined(current)
    if (real !== undefined) return real
    const parent = resolve(current, '..')
    if (parent === current) return current
    current = parent
  }
}

function looksLikeUri(value) {
  return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value)
}

/**
 * Build the path scope for one tool call.
 *
 * @param {object} options - scope inputs.
 * @param {string} options.baseDir - absolute session working directory.
 * @param {readonly string[]} [options.additionalRoots] - extra writable roots.
 * @param {boolean} [options.allowOutside] - accept any path when true.
 * @param {string} [options.sessionId] - owning Session.
 * @returns {{
 *   baseDir: string,
 *   roots: readonly string[],
 *   allowOutside: boolean,
 *   sessionId: string | undefined,
 *   resolve(requested: string): { path: string, display: string, memory: boolean },
 *   displayOf(absolute: string): string,
 * }}
 */
export function createScope({ baseDir, additionalRoots = [], allowOutside = false, sessionId }) {
  const root = resolve(baseDir)
  const roots = [root, ...additionalRoots.map((entry) => resolve(entry))].filter(
    (entry, index, list) => list.indexOf(entry) === index,
  )
  const realRoots = roots.map((entry) => realpathOrUndefined(entry) ?? entry)

  function displayOf(absolute) {
    return isInside(root, absolute) ? relative(root, absolute) || '.' : absolute
  }

  function resolveRequested(requested) {
    if (requested === ':memory:') {
      return { path: ':memory:', display: ':memory:', memory: true }
    }
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new Error('The database path is empty.')
    }
    const value = requested.trim()
    if (looksLikeUri(value)) {
      throw new Error(`Database URIs are not accepted: "${value}". Use a file path.`)
    }
    if (!/^[A-Za-z]:[\\/]/.test(value) && value.includes(':')) {
      throw new Error(
        `Colons are not allowed in database paths: "${value}". This also rules out file: URIs and NTFS alternate data streams.`,
      )
    }
    const absolute = isAbsolute(value) ? resolve(value) : resolve(root, value)

    if (allowOutside) {
      return { path: absolute, display: absolute, memory: false }
    }

    for (const candidate of roots) {
      if (!isInside(candidate, absolute)) continue
      const realAncestorPath = realAncestor(absolute)
      const allowed = realRoots.some((entry) => isInside(entry, realAncestorPath))
      if (allowed) {
        return { path: absolute, display: displayOf(absolute), memory: false }
      }
      break
    }
    throw new Error(
      `Path is outside the sandbox: ${absolute}. Allowed roots: ${roots.join(', ')}. ` +
        'Set allowOutsideWorkspace: true in the plugin config to opt out.',
    )
  }

  return { baseDir: root, roots, allowOutside, sessionId, resolve: resolveRequested, displayOf }
}
