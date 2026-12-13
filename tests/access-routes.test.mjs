/**
 * Host route tests for the Settings page: the access whitelist API and the
 * editable runtime settings API.
 *
 * Everything runs offline against fake `request` / `response` objects and a
 * fake access store; the settings store uses a temporary directory so the
 * persistence path and the live-config mutation are exercised for real.
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  API_PREFIX,
  admitted,
  registerAccessRoutes,
  writeOriginAllowed
} from '../lib/access-routes.js'
import { normalizeConfig } from '../lib/config.js'
import {
  EDITABLE_SETTINGS,
  createSettingsStore,
  defaultSettingsFile,
  validateSettingsPatch
} from '../lib/settings-store.js'

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const ACCESS_PATH = API_PREFIX + '/access'
const FORGET_PATH = API_PREFIX + '/access/forget'
const SETTINGS_PATH = API_PREFIX + '/settings'

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

/** A whitelist store with the same surface as `createAccessStore`. */
function createFakeAccess(entries = []) {
  const map = new Map(entries.map((entry) => [entry.hash, { ...entry }]))
  return {
    file: 'C:/tmp/dsh-sql/access.json',
    has: (hash) => map.has(hash),
    get: (hash) => map.get(hash),
    remember: (entry) => {
      map.set(entry.hash, { ...entry })
      return entry.hash
    },
    forget: (hash) => map.delete(hash),
    list: () => [...map.values()]
  }
}

/** Two representative whitelist entries. */
function sampleEntries() {
  return [
    { hash: HASH_A, driver: 'sqlite', target: 'C:/work/test.db', addedAt: '2026-01-02T03:04:05.000Z', note: 'test database' },
    { hash: HASH_B, driver: 'mysql', target: 'mysql://db.local:3306', addedAt: '2026-01-03T04:05:06.000Z', note: 'staging' }
  ]
}

/** EventEmitter-shaped fake request that emits its body on the next tick. */
function createRequest({ method = 'GET', url = '/', headers = {}, body = '' } = {}) {
  const request = new EventEmitter()
  request.method = method
  request.url = url
  request.headers = headers
  request.destroy = () => {}
  setImmediate(() => {
    if (body !== '') request.emit('data', Buffer.from(body))
    request.emit('end')
  })
  return request
}

/** Fake response recording status, headers and body. */
function createResponse() {
  const state = { status: 0, headers: null, body: '' }
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const response = {
    writeHead(status, headers) {
      state.status = status
      state.headers = headers ?? null
      return response
    },
    end(body) {
      state.body = typeof body === 'string' ? body : ''
      resolveDone(state)
      return response
    },
    destroy() {}
  }
  return { response, done }
}

/** Call one registered route the way the web server would. */
async function callRoute(harness, path, options = {}) {
  const route = harness.routes.get(path)
  assert.ok(route !== undefined, `route not registered: ${path}`)
  const { response, done } = createResponse()
  route.handler(createRequest(options), response)
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no response for ${path}`)), 2000)
  })
  try {
    const state = await Promise.race([done, timeout])
    return { ...state, json: () => JSON.parse(state.body) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Build a scope that captures exact routes, plus an optional settings store.
 *
 * @param {{ rejection?: number, connection?: object, entries?: object[], rawConfig?: object }} options - fake wiring.
 */
function createHarness(options = {}) {
  const routes = new Map()
  const server = {
    register({ kind, path, handler }) {
      routes.set(path, { kind, handler })
      return { dispose() {} }
    }
  }
  const scope = {
    webServer: server,
    effect(fn) {
      return fn()
    }
  }
  const ctx = {
    get() {
      if (options.connection !== undefined) return options.connection
      if (options.rejection === undefined) return undefined
      return { requestRejection: () => options.rejection }
    }
  }
  const access = createFakeAccess(options.entries ?? sampleEntries())

  let settingsStore
  let settingsDir
  let config
  const rawConfig = options.rawConfig ?? { maxRows: 100 }
  if (options.settings === true) {
    settingsDir = mkdtempSync(join(tmpdir(), 'dsh-sql-settings-'))
    settingsStore = createSettingsStore(join(settingsDir, 'settings.json'))
    config = normalizeConfig(rawConfig)
  }

  registerAccessRoutes(scope, {
    ctx,
    access,
    ...(options.settings === true ? { settingsStore, config, rawConfig } : {})
  })

  return {
    routes,
    scope,
    server,
    ctx,
    access,
    settingsStore,
    settingsDir,
    config,
    rawConfig,
    cleanup() {
      if (settingsDir !== undefined) rmSync(settingsDir, { recursive: true, force: true })
    }
  }
}

/* ------------------------------------------------------------------ */
/* Access whitelist routes                                             */
/* ------------------------------------------------------------------ */

test('GET /dsh-sql/api/access lists the whitelist entries', async () => {
  const harness = createHarness()
  try {
    const route = harness.routes.get(ACCESS_PATH)
    assert.equal(route.kind, 'exact')
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 200)
    assert.match(result.headers['content-type'], /^application\/json/)
    const body = result.json()
    assert.equal(body.ok, true)
    assert.equal(body.accessFile, 'C:/tmp/dsh-sql/access.json')
    assert.equal(body.count, 2)
    assert.equal(body.entries.length, 2)
    assert.equal(body.entries[0].hash, HASH_A)
    assert.equal(body.entries[1].driver, 'mysql')
  } finally {
    harness.cleanup()
  }
})

test('a non-GET request on the access route is 405', async () => {
  const harness = createHarness()
  try {
    const result = await callRoute(harness, ACCESS_PATH, { method: 'POST', body: '{}' })
    assert.equal(result.status, 405)
    assert.equal(result.body, '')
    const forget = await callRoute(harness, FORGET_PATH, { method: 'GET' })
    assert.equal(forget.status, 405)
  } finally {
    harness.cleanup()
  }
})

test('a rejected connection.requestRejection yields 403', async () => {
  const harness = createHarness({ rejection: 403 })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 403)
    assert.deepEqual(result.json(), { error: 'forbidden' })
  } finally {
    harness.cleanup()
  }
})

test('a refused DSH 0.3.0 connection.admit yields its status', async () => {
  const harness = createHarness({ connection: { admit: () => ({ rejection: 403 }) } })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 403)
    assert.deepEqual(result.json(), { error: 'forbidden' })
  } finally {
    harness.cleanup()
  }
})

test('a carrier-admitted Peer bypasses connection.admit()', () => {
  // 0.3's webServer already admitted the route and passes its Peer; re-asking
  // admit() on the raw request is what produced the settings-page 403.
  const ctx = { get: () => ({ admit: () => ({ rejection: 403 }) }) }
  assert.equal(admitted(ctx, { headers: {} }, {}, { id: 'p1' }), true)
})

test('an admitted DSH 0.3.0 peer passes and the route answers', async () => {
  const harness = createHarness({ connection: { admit: () => ({ peer: { id: 'p1' } }) } })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 200)
    assert.equal(result.json().count, 2)
  } finally {
    harness.cleanup()
  }
})

test('connection.admit wins over the legacy requestRejection helper', async () => {
  let legacyCalls = 0
  const harness = createHarness({
    connection: {
      admit: () => ({ peer: { id: 'p1' } }),
      requestRejection: () => {
        legacyCalls += 1
        return 403
      }
    }
  })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 200)
    assert.equal(legacyCalls, 0)
  } finally {
    harness.cleanup()
  }
})

test('a throwing connection.admit fails closed with 403', async () => {
  const harness = createHarness({ connection: { admit: () => { throw new Error('boom') } } })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 403)
    assert.deepEqual(result.json(), { error: 'forbidden' })
  } finally {
    harness.cleanup()
  }
})

test('a 503 connection.admit rejection is surfaced as unavailable', async () => {
  const harness = createHarness({ connection: { admit: () => ({ rejection: 503 }) } })
  try {
    const result = await callRoute(harness, ACCESS_PATH)
    assert.equal(result.status, 503)
    assert.deepEqual(result.json(), { error: 'unavailable' })
  } finally {
    harness.cleanup()
  }
})

test('a connection service without an admission API fails closed', async () => {
  const harness = createHarness({ connection: {} })
  try {
    const bare = await callRoute(harness, ACCESS_PATH)
    assert.equal(bare.status, 403)
    const local = await callRoute(harness, ACCESS_PATH, { headers: { origin: 'http://127.0.0.1:4945' } })
    assert.equal(local.status, 403)
  } finally {
    harness.cleanup()
  }
})

test('POST /dsh-sql/api/access/forget removes a valid hash and returns the new count', async () => {
  const harness = createHarness()
  try {
    const result = await callRoute(harness, FORGET_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: HASH_A })
    })
    assert.equal(result.status, 200)
    assert.deepEqual(result.json(), { ok: true, removed: true, count: 1 })
    assert.equal(harness.access.has(HASH_A), false)
    assert.equal(harness.access.list().length, 1)
  } finally {
    harness.cleanup()
  }
})

test('forget normalizes an upper-case hash and reports a missing entry', async () => {
  const harness = createHarness()
  try {
    const upper = await callRoute(harness, FORGET_PATH, {
      method: 'POST',
      body: JSON.stringify({ hash: HASH_A.toUpperCase() })
    })
    assert.equal(upper.status, 200)
    assert.equal(upper.json().removed, true)
    assert.equal(upper.json().count, 1)
    const again = await callRoute(harness, FORGET_PATH, {
      method: 'POST',
      body: JSON.stringify({ hash: HASH_A })
    })
    assert.equal(again.status, 200)
    assert.deepEqual(again.json(), { ok: true, removed: false, count: 1 })
  } finally {
    harness.cleanup()
  }
})

test('forget rejects a bad hash with 400 and changes nothing', async () => {
  const harness = createHarness()
  try {
    for (const hash of ['not-a-hash', 'abc', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), undefined]) {
      const result = await callRoute(harness, FORGET_PATH, {
        method: 'POST',
        body: JSON.stringify({ hash })
      })
      assert.equal(result.status, 400, `hash ${String(hash)}`)
      assert.match(result.json().error, /64-character hex/)
    }
    const badJson = await callRoute(harness, FORGET_PATH, { method: 'POST', body: '{nope' })
    assert.equal(badJson.status, 400)
    assert.match(badJson.json().error, /invalid JSON/)
    assert.equal(harness.access.list().length, 2)
  } finally {
    harness.cleanup()
  }
})

test('an explicit external http(s) Origin is refused on writes', async () => {
  const harness = createHarness()
  try {
    for (const origin of ['https://evil.example', 'http://evil.example:8080']) {
      const result = await callRoute(harness, FORGET_PATH, {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ hash: HASH_A })
      })
      assert.equal(result.status, 403, origin)
      assert.deepEqual(result.json(), { error: 'forbidden' })
    }
    assert.equal(harness.access.list().length, 2)
  } finally {
    harness.cleanup()
  }
})

test('writeOriginAllowed accepts missing, null and opaque origins only', () => {
  const request = (origin) => ({ headers: origin === undefined ? {} : { origin } })
  assert.equal(writeOriginAllowed(request(undefined)), true)
  assert.equal(writeOriginAllowed(request('null')), true)
  assert.equal(writeOriginAllowed(request('')), true)
  assert.equal(writeOriginAllowed(request('dsh-app://app')), true)
  assert.equal(writeOriginAllowed(request('http://127.0.0.1:4945')), false)
  assert.equal(writeOriginAllowed(request('https://evil.example')), false)
})

test('admission falls back to a loopback origin rule without a connection service', async () => {
  const harness = createHarness()
  try {
    const remote = await callRoute(harness, ACCESS_PATH, { headers: { origin: 'https://evil.example' } })
    assert.equal(remote.status, 403)
    const local = await callRoute(harness, ACCESS_PATH, { headers: { origin: 'http://127.0.0.1:4945' } })
    assert.equal(local.status, 200)
    const opaque = await callRoute(harness, ACCESS_PATH, { headers: { origin: 'null' } })
    assert.equal(opaque.status, 200)
    // The real deployment composes `connection.admit`, which admits
    // the desktop page; this fallback only knows plain URLs and a non-loopback
    // host such as `dsh-app://app` stays refused.
    const appUrl = await callRoute(harness, ACCESS_PATH, { headers: { origin: 'dsh-app://app' } })
    assert.equal(appUrl.status, 403)
  } finally {
    harness.cleanup()
  }
})

test('admitted() sends its own 403 for a throwing requestRejection', () => {
  const seen = []
  const response = {
    writeHead(status, headers) {
      seen.push({ status, headers })
      return response
    },
    end(body) {
      seen.push({ body })
      return response
    }
  }
  const ctx = { get: () => ({ requestRejection: () => { throw new Error('boom') } }) }
  assert.equal(admitted(ctx, { headers: {} }, response), false)
  assert.equal(seen[0].status, 403)
  assert.equal(JSON.parse(seen[1].body).error, 'forbidden')
})

test('registerAccessRoutes does nothing without a web server, but uses get()', () => {
  let effects = 0
  registerAccessRoutes({ effect: (fn) => { effects += 1; return fn() } }, {
    ctx: { get: () => undefined },
    access: createFakeAccess()
  })
  assert.equal(effects, 0)

  const routes = new Map()
  const server = {
    register({ path, handler }) {
      routes.set(path, handler)
      return { dispose() {} }
    }
  }
  const registered = registerAccessRoutes({
    get: (key) => (key === 'webServer' ? server : undefined),
    effect: (fn) => fn()
  }, { ctx: { get: () => undefined }, access: createFakeAccess() })
  assert.equal(registered, undefined)
  assert.equal(routes.has(ACCESS_PATH), true)
  assert.equal(routes.has(SETTINGS_PATH), false)
})

/* ------------------------------------------------------------------ */
/* Settings store                                                      */
/* ------------------------------------------------------------------ */

test('defaultSettingsFile() lives beside the access whitelist', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(tmpdir(), 'dsh-home-test')
  try {
    assert.equal(
      defaultSettingsFile(),
      join(process.env.DSH_HOME, 'plugin-data', 'dsh-sql', 'settings.json')
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
  assert.match(defaultSettingsFile(), /dsh-sql[\\/]settings\.json$/)
})

test('settings store tolerates a missing or malformed file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sql-store-'))
  try {
    const file = join(dir, 'nested', 'settings.json')
    const store = createSettingsStore(file)
    assert.deepEqual(store.read(), {})
    writeFileSync(join(dir, 'broken.json'), '{not json', 'utf8')
    assert.deepEqual(createSettingsStore(join(dir, 'broken.json')).read(), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings store write merges, persists and resets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sql-store-'))
  try {
    const file = join(dir, 'plugin-data', 'settings.json')
    const store = createSettingsStore(file)
    assert.deepEqual(store.write({ maxRows: 50 }), { maxRows: 50 })
    assert.deepEqual(store.write({ mysqlSsl: true }), { maxRows: 50, mysqlSsl: true })
    assert.deepEqual(store.read(), { maxRows: 50, mysqlSsl: true })
    assert.equal(existsSync(file), true)
    assert.equal(existsSync(file + '.tmp'), false)

    // A second store over the same file sees the persisted overlay.
    assert.deepEqual(createSettingsStore(file).read(), { maxRows: 50, mysqlSsl: true })

    assert.deepEqual(store.reset(), {})
    assert.deepEqual(store.read(), {})
    assert.equal(existsSync(file), false)
    assert.deepEqual(store.reset(), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('validateSettingsPatch accepts known keys and rejects the rest', () => {
  const valid = validateSettingsPatch({ maxRows: 10, allowOutsideWorkspace: true })
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.patch, { maxRows: 10, allowOutsideWorkspace: true })
  assert.equal(validateSettingsPatch({}).ok, true)

  const unknown = validateSettingsPatch({ nope: 1 })
  assert.equal(unknown.ok, false)
  assert.match(unknown.error, /unknown setting: nope/)

  for (const raw of [
    { maxRows: 0 },
    { maxRows: '50' },
    { maxRows: 1.5 },
    { maxBytes: 100 },
    { connectTimeoutMs: 999 },
    { mysqlSsl: 'yes' },
    { allowOutsideWorkspace: 1 }
  ]) {
    assert.equal(validateSettingsPatch(raw).ok, false, JSON.stringify(raw))
  }
  assert.equal(validateSettingsPatch(null).ok, false)
  assert.equal(validateSettingsPatch([]).ok, false)
})

/* ------------------------------------------------------------------ */
/* Settings routes                                                     */
/* ------------------------------------------------------------------ */

test('GET /dsh-sql/api/settings returns the ten editable values', async () => {
  const harness = createHarness({ settings: true })
  try {
    const result = await callRoute(harness, SETTINGS_PATH)
    assert.equal(result.status, 200)
    const body = result.json()
    assert.equal(body.ok, true)
    assert.deepEqual(Object.keys(body.settings).sort(), EDITABLE_SETTINGS.map((field) => field.key).sort())
    assert.equal(body.settings.maxRows, 100)
    assert.equal(body.settings.maxBytes, 256 * 1024)
    assert.equal(body.settings.allowOutsideWorkspace, false)
  } finally {
    harness.cleanup()
  }
})

test('POST /dsh-sql/api/settings persists a patch and mutates the live config', async () => {
  const harness = createHarness({ settings: true })
  try {
    const result = await callRoute(harness, SETTINGS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxRows: 50, maxBytes: 131072, allowOutsideWorkspace: true, mysqlSsl: true })
    })
    assert.equal(result.status, 200)
    const body = result.json()
    assert.equal(body.ok, true)
    assert.equal(body.settings.maxRows, 50)
    assert.equal(body.settings.maxBytes, 131072)
    assert.equal(body.settings.allowOutsideWorkspace, true)
    assert.equal(body.settings.mysqlSsl, true)

    // The live object running tools hold is mutated in place.
    assert.equal(harness.config.maxRows, 50)
    assert.equal(harness.config.allowOutsideWorkspace, true)
    // ...and the overlay was persisted.
    assert.deepEqual(harness.settingsStore.read(), {
      maxRows: 50,
      maxBytes: 131072,
      allowOutsideWorkspace: true,
      mysqlSsl: true
    })

    // A later partial patch must not erase earlier keys.
    const second = await callRoute(harness, SETTINGS_PATH, {
      method: 'POST',
      body: JSON.stringify({ maxTables: 12 })
    })
    assert.equal(second.status, 200)
    assert.equal(second.json().settings.maxRows, 50)
    assert.equal(second.json().settings.maxTables, 12)
    assert.equal(harness.config.maxRows, 50)
    assert.equal(harness.settingsStore.read().maxRows, 50)

    const reread = await callRoute(harness, SETTINGS_PATH)
    assert.equal(reread.json().settings.maxTables, 12)
  } finally {
    harness.cleanup()
  }
})

test('POST /dsh-sql/api/settings rejects an unknown key with 400', async () => {
  const harness = createHarness({ settings: true })
  try {
    const result = await callRoute(harness, SETTINGS_PATH, {
      method: 'POST',
      body: JSON.stringify({ nope: true })
    })
    assert.equal(result.status, 400)
    assert.match(result.json().error, /unknown setting: nope/)
    assert.deepEqual(harness.settingsStore.read(), {})
    assert.equal(harness.config.maxRows, 100)
  } finally {
    harness.cleanup()
  }
})

test('POST /dsh-sql/api/settings rejects invalid values with 400', async () => {
  const harness = createHarness({ settings: true })
  try {
    for (const patch of [{ maxRows: 0 }, { maxRows: 'many' }, { maxBytes: 100 }, { mysqlSsl: 'yes' }]) {
      const result = await callRoute(harness, SETTINGS_PATH, {
        method: 'POST',
        body: JSON.stringify(patch)
      })
      assert.equal(result.status, 400, JSON.stringify(patch))
      assert.equal(typeof result.json().error, 'string')
    }
    for (const body of ['{nope', 'null', '[]']) {
      const result = await callRoute(harness, SETTINGS_PATH, { method: 'POST', body })
      assert.equal(result.status, 400, body)
    }
    assert.deepEqual(harness.settingsStore.read(), {})
    assert.equal(harness.config.maxRows, 100)
  } finally {
    harness.cleanup()
  }
})

test('POST /dsh-sql/api/settings refuses an external Origin and applies no patch', async () => {
  const harness = createHarness({ settings: true })
  try {
    const result = await callRoute(harness, SETTINGS_PATH, {
      method: 'POST',
      headers: { origin: 'https://evil.example' },
      body: JSON.stringify({ maxRows: 7 })
    })
    assert.equal(result.status, 403)
    assert.deepEqual(result.json(), { error: 'forbidden' })
    assert.deepEqual(harness.settingsStore.read(), {})
    assert.equal(harness.config.maxRows, 100)
  } finally {
    harness.cleanup()
  }
})

test('the settings route needs admission and only answers GET/POST', async () => {
  const rejected = createHarness({ settings: true, rejection: 401 })
  try {
    const result = await callRoute(rejected, SETTINGS_PATH, {
      method: 'POST',
      body: JSON.stringify({ maxRows: 7 })
    })
    assert.equal(result.status, 401)
    assert.deepEqual(rejected.settingsStore.read(), {})
  } finally {
    rejected.cleanup()
  }

  const harness = createHarness({ settings: true })
  try {
    const result = await callRoute(harness, SETTINGS_PATH, { method: 'PUT' })
    assert.equal(result.status, 405)
    assert.equal(result.body, '')
  } finally {
    harness.cleanup()
  }
})

test('the settings route is absent when no settings store is wired', () => {
  const harness = createHarness()
  try {
    assert.equal(harness.routes.has(SETTINGS_PATH), false)
    assert.equal(harness.routes.has(ACCESS_PATH), true)
  } finally {
    harness.cleanup()
  }
})
