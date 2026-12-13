/**
 * Host HTTP routes behind the Settings page.
 *
 * Two small APIs live under `/dsh-sql/api`:
 *
 * - `GET /access` and `POST /access/forget` manage the connection access
 *   whitelist stored by `sql_access`.
 * - `GET /settings` and `POST /settings` read and update the runtime constants
 *   (limits and MySQL/TLS switches) without editing the bundle row.
 *
 * Reads are admitted by the Host's browser-credential check
 * exactly like the other plugin settings pages. DSH 0.3.0 replaced
 * `connection.requestRejection` with `connection.admit(request)` (returns
 * `{ peer }` or `{ rejection }`); both shapes are honoured here so this build
 * keeps admitting requests on 0.2.x hosts too. Writes additionally reject an
 * explicit external http(s) origin while accepting a missing or opaque origin,
 * which the desktop page sends.
 *
 * Saving settings mutates the live config object in place, so tools that are
 * already running see the new limits on their next call.
 *
 * @module @qeggs-dev/dsh-sql/lib/access-routes
 */

import { normalizeConfig } from './config.js'
import { editableSettings, validateSettingsPatch } from './settings-store.js'

/** Route prefix owned by this plugin. */
export const API_PREFIX = '/dsh-sql/api'

/** Largest accepted JSON body. */
const MAX_BODY_BYTES = 256 * 1024

/** A connection identity hash is a SHA-256 hex digest. */
const HASH_PATTERN = /^[0-9a-f]{64}$/u

/**
 * Short human message from an unknown error.
 *
 * @param {unknown} error - thrown value.
 * @returns {string} message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Send one JSON response.
 *
 * @param {import('node:http').ServerResponse} response - response.
 * @param {number} status - HTTP status.
 * @param {unknown} value - JSON value.
 */
export function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * Read a request body as UTF-8 text, bounded in size.
 *
 * @param {import('node:http').IncomingMessage} request - request.
 * @returns {Promise<string>} body text.
 */
export function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

/**
 * Whether a write may come from this Origin.
 *
 * A missing, `null`, or non-http(s) origin is allowed: the desktop page's
 * opaque origin (`dsh-app://app`) is normal. An explicit external http(s)
 * origin is refused, which blocks a cross-site form or fetch.
 *
 * @param {import('node:http').IncomingMessage} request - request.
 * @returns {boolean} true when allowed.
 */
export function writeOriginAllowed(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin.length === 0 || origin === 'null') return true
  let url
  try {
    url = new URL(origin)
  } catch {
    return true
  }
  return url.protocol !== 'http:' && url.protocol !== 'https:'
}

/**
 * Apply the Host browser-admission check.
 *
 * @param {any} ctx - plugin context.
 * @param {import('node:http').IncomingMessage} request - request.
 * @param {import('node:http').ServerResponse} response - response.
 * @param {object} [peer] - the webServer's admitted Peer, when it provides one.
 * @returns {boolean} true when the request may proceed.
 */
export function admitted(ctx, request, response, peer) {
  // 0.3's webServer already admitted the route and passes its Peer; asking
  // connection.admit() again on the raw IncomingMessage rejects the page
  // request (its url is a relative string, not an absolute URL).
  if (peer !== undefined) return true
  const connection = ctx.get?.('connection')
  if (connection !== undefined) {
    let rejection
    // DSH >= 0.3.0: `admit()` is authoritative and returns `{ peer }` or
    // `{ rejection }`; `requestRejection` no longer exists there. Prefer it
    // when present so a request admitted by the Host is never downgraded to
    // the weaker Origin fallback below.
    const hasAdmit = typeof connection.admit === 'function'
    const hasLegacy = typeof connection.requestRejection === 'function'
    if (hasAdmit) {
      try {
        const admission = connection.admit(request)
        if (admission === undefined || admission === null) throw new Error('no admission')
        rejection = admission.rejection
      } catch {
        rejection = 403
      }
    } else if (hasLegacy) {
      // DSH 0.2.x helper: `undefined` means admitted, a status means refused.
      try {
        rejection = connection.requestRejection(request)
      } catch {
        rejection = 403
      }
    } else {
      // A connection service with no admission API cannot vouch for a request:
      // fail closed rather than admitting everything. Only a deployment with no
      // connection service at all reaches the Origin rule below.
      rejection = 403
    }
    if (rejection !== undefined) {
      // 503 means the Host has no credential verifier available right now;
      // keep the status so the page can retry instead of treating it as 403.
      sendJson(response, rejection, { error: rejection >= 500 ? 'unavailable' : 'forbidden' })
      return false
    }
    return true
  }
  // No connection service in this deployment: fall back to a loopback origin
  // rule, which still blocks a remote page from reading local data.
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin.length > 0 && origin !== 'null') {
    try {
      const url = new URL(origin)
      if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost' && url.hostname !== '[::1]') {
        sendJson(response, 403, { error: 'forbidden' })
        return false
      }
    } catch {
      // Opaque or non-URL origin: allowed.
    }
  }
  return true
}

/**
 * Register every route this plugin owns.
 *
 * @param {any} scope - injected scope carrying `webServer`.
 * @param {object} deps - wiring.
 * @param {any} deps.ctx - plugin context for admission.
 * @param {{ file: string, list(): object[], forget(hash: string): boolean }} deps.access - access whitelist store.
 * @param {object} [deps.settingsStore] - runtime settings overlay; settings routes
 *   are only registered when this and `config` are present.
 * @param {object} [deps.config] - live effective config, mutated in place on save.
 * @param {object} [deps.rawConfig] - bundle-row config, the base the overlay is merged over.
 */
export function registerAccessRoutes(scope, { ctx, access, settingsStore, config, rawConfig = {} }) {
  const server = scope.webServer ?? scope.get?.('webServer')
  if (server === undefined) return
  const route = (path, handler) => scope.effect(
    () => server.register({ kind: 'exact', path, handler }),
    `dsh-sql: ${path}`,
  )

  route(`${API_PREFIX}/access`, (request, response, peer) => {
    if (request.method !== 'GET') {
      response.writeHead(405)
      response.end()
      return
    }
    if (!admitted(ctx, request, response, peer)) return
    const entries = access.list()
    sendJson(response, 200, {
      ok: true,
      accessFile: access.file,
      count: entries.length,
      entries,
    })
  })

  route(`${API_PREFIX}/access/forget`, (request, response, peer) => {
    if (request.method !== 'POST') {
      response.writeHead(405)
      response.end()
      return
    }
    if (!admitted(ctx, request, response, peer)) return
    if (!writeOriginAllowed(request)) {
      sendJson(response, 403, { error: 'forbidden' })
      return
    }
    readBody(request).then((text) => {
      let body
      try {
        body = JSON.parse(text)
      } catch {
        return sendJson(response, 400, { error: 'invalid JSON body' })
      }
      const hash = typeof body?.hash === 'string' ? body.hash.trim().toLowerCase() : ''
      if (!HASH_PATTERN.test(hash)) {
        return sendJson(response, 400, { error: 'hash must be a 64-character hex string' })
      }
      let removed
      try {
        removed = access.forget(hash)
      } catch (error) {
        return sendJson(response, 500, { error: messageOf(error) })
      }
      sendJson(response, 200, { ok: true, removed, count: access.list().length })
    }).catch((error) => sendJson(response, 400, { error: messageOf(error) }))
  })

  if (settingsStore === undefined || config === undefined) return

  route(`${API_PREFIX}/settings`, (request, response, peer) => {
    if (request.method === 'GET') {
      if (!admitted(ctx, request, response, peer)) return
      sendJson(response, 200, { ok: true, settings: editableSettings(config) })
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405)
      response.end()
      return
    }
    if (!admitted(ctx, request, response, peer)) return
    if (!writeOriginAllowed(request)) {
      sendJson(response, 403, { error: 'forbidden' })
      return
    }
    readBody(request).then((text) => {
      let body
      try {
        body = JSON.parse(text)
      } catch {
        return sendJson(response, 400, { error: 'invalid JSON body' })
      }
      const checked = validateSettingsPatch(body)
      if (checked.ok !== true) return sendJson(response, 400, { error: checked.error })
      try {
        const stored = settingsStore.write(checked.patch)
        // Recompute from the bundle row overlaid with every persisted value, not
        // from this patch alone, so earlier saved keys stay in effect.
        const effective = normalizeConfig({ ...rawConfig, ...stored })
        Object.assign(config, effective)
      } catch (error) {
        return sendJson(response, 500, { error: messageOf(error) })
      }
      sendJson(response, 200, { ok: true, settings: editableSettings(config) })
    }).catch((error) => sendJson(response, 400, { error: messageOf(error) }))
  })
}
