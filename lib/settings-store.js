/**
 * Runtime settings overlay.
 *
 * The bundle row (`cordis.patch.yml`) still supplies the initial constants, but
 * the Settings page changes them at runtime. Persisted values live in a small
 * JSON file next to the access whitelist and are merged over the row config, so
 * saving a limit never rewrites the bundle.
 *
 * Only the ten keys in {@link EDITABLE_SETTINGS} are writable through the page:
 * every other config field is either derived or deliberately fixed at load time.
 *
 * @module @qeggs-dev/dsh-sql/lib/settings-store
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Editable settings: kind and bounds mirror {@link module:@qeggs-dev/dsh-sql/lib/config}.
 *
 * The minimums match `normalizeConfig`'s own floors, so a patch this module
 * accepts can never be silently rewritten by normalization.
 */
export const EDITABLE_SETTINGS = Object.freeze([
  { key: 'maxRows', kind: 'integer', min: 1 },
  { key: 'maxBytes', kind: 'integer', min: 1024 },
  { key: 'maxTables', kind: 'integer', min: 1 },
  { key: 'maxFileRows', kind: 'integer', min: 1 },
  { key: 'busyTimeoutMs', kind: 'integer', min: 0 },
  { key: 'connectTimeoutMs', kind: 'integer', min: 1000 },
  { key: 'allowOutsideWorkspace', kind: 'boolean' },
  { key: 'mysqlAllowPublicKeyRetrieval', kind: 'boolean' },
  { key: 'mysqlSsl', kind: 'boolean' },
  { key: 'mysqlSslRejectUnauthorized', kind: 'boolean' },
])

/** Editable keys in page order, for payload picking. */
const EDITABLE_KEYS = EDITABLE_SETTINGS.map((field) => field.key)

const FIELD_BY_KEY = new Map(EDITABLE_SETTINGS.map((field) => [field.key, field]))

/** Default settings file location (same home as the access whitelist). */
export function defaultSettingsFile() {
  const home = process.env.DSH_HOME
  return home
    ? join(home, 'plugin-data', 'dsh-sql', 'settings.json')
    : join(homedir(), '.dsh', 'dsh-sql', 'settings.json')
}

/**
 * Pick the editable keys out of a normalized config.
 *
 * @param {Record<string, unknown>} config - effective config.
 * @returns {Record<string, unknown>} the ten editable values.
 */
export function editableSettings(config) {
  const settings = {}
  for (const key of EDITABLE_KEYS) settings[key] = config?.[key]
  return settings
}

/**
 * Validate one partial settings patch.
 *
 * Unknown keys are rejected rather than ignored, so a typo in the page (or a
 * stale Client) fails loudly instead of appearing to save.
 *
 * @param {unknown} raw - parsed JSON body.
 * @returns {{ ok: true, patch: Record<string, number | boolean> } | { ok: false, error: string }} result.
 */
export function validateSettingsPatch(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'settings must be a JSON object' }
  }
  const patch = {}
  for (const [key, value] of Object.entries(raw)) {
    const field = FIELD_BY_KEY.get(key)
    if (field === undefined) return { ok: false, error: `unknown setting: ${key}` }
    if (field.kind === 'boolean') {
      if (typeof value !== 'boolean') return { ok: false, error: `${key} must be a boolean` }
    } else if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < field.min) {
      return { ok: false, error: `${key} must be an integer >= ${field.min}` }
    }
    patch[key] = value
  }
  return { ok: true, patch }
}

/**
 * Read/write the runtime settings overlay.
 *
 * `read()` returns the whole persisted object (or `{}` when the file is
 * missing/malformed). `write(patch)` merges into that object and returns the
 * merged one, so later patches are not overwritten by earlier ones.
 *
 * @param {string} file - absolute path of the JSON store.
 * @returns {{
 *   file: string,
 *   read(): Record<string, unknown>,
 *   write(patch: Record<string, unknown>): Record<string, unknown>,
 *   reset(): Record<string, unknown>,
 * }}
 */
export function createSettingsStore(file) {
  function read() {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      /* missing or malformed: no overrides */
    }
    return {}
  }

  function write(patch) {
    const source = patch !== null && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
    const data = { ...read(), ...source }
    mkdirSync(dirname(file), { recursive: true })
    // Write a sibling file, then rename: a crash never leaves a half-written
    // settings file that the next start would silently fall back from.
    const temporary = `${file}.tmp`
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
    try {
      renameSync(temporary, file)
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        /* the original settings file is still intact */
      }
      throw error
    }
    return data
  }

  function reset() {
    try {
      unlinkSync(file)
    } catch {
      /* already absent */
    }
    return {}
  }

  return { file, read, write, reset }
}
