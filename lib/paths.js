/**
 * Database-file path policy.
 *
 * The plugin runs in the Host process, which the OS lets write anywhere the
 * user can. The sandbox therefore has to be enforced here: a database path is
 * only accepted when it resolves inside the session's working directory (or one
 * of the sandbox's additional writable roots), unless the row explicitly opts
 * out.
 *
 * A scope is built per tool call, because a Session's working directory is not
 * the profile directory and can change while the plugin stays loaded.
 * Symlinks and junctions are checked by resolving the deepest existing
 * ancestor, because a database file usually does not exist yet.
 *
 * @module @qeggs-dev/dsh-sqlite/lib/paths
 */

import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** `true` when `candidate` is `root` itself or lives below it. */
export function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** Real path, or `undefined` when the path does not exist. */
function realpathOrUndefined(target) {
  try {
    return realpathSync.native(target)
  } catch {
    return undefined
  }
}

/** Deepest existing ancestor of `target`, realpath-resolved. */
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

/** `true` when a value looks like a URI scheme instead of a Windows drive. */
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
 * @param {string} [options.sessionId] - owning Session, used to isolate `:memory:` connections.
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

  /** Short, portable form of an accepted absolute path. */
  function displayOf(absolute) {
    return isInside(root, absolute) ? relative(root, absolute) || '.' : absolute
  }

  /**
   * Resolve one requested database path under the policy.
   *
   * @param {string} requested - path from config or a tool argument.
   * @returns {{ path: string, display: string, memory: boolean }}
   * @throws {Error} when the path is outside every allowed root.
   */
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
    // Windows treats `name:stream` as an NTFS alternate data stream and any
    // `scheme:` without slashes as a URI. Only a drive letter may precede ':'.
    if (!/^[A-Za-z]:[\\/]/.test(value) && value.includes(':')) {
      throw new Error(
        `Colons are not allowed in database paths: "${value}". ` +
          'This also rules out file: URIs and NTFS alternate data streams.',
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
