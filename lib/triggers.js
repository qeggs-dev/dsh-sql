/**
 * Trigger helpers shared by sql_trigger: DDL construction and per-driver
 * metadata queries. DDL is built from validated identifiers, never from raw
 * user text, so a name cannot smuggle a second statement.
 *
 * @module @qeggs-dev/dsh-sql/lib/triggers
 */

import { quoteIdent } from './sql.js'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/
const EVENTS = ['insert', 'update', 'delete']
const TIMINGS = ['before', 'after', 'instead_of']

/** Validate one simple SQL identifier. */
export function assertIdentifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) {
    throw new Error(label + ' must be a simple identifier (letters, digits, _ and $; no quotes or dots).')
  }
  return value
}

/** Quote a possibly schema-qualified identifier. */
function qualified(value, label, driver) {
  const parts = String(value).split('.')
  if (parts.length > 2) throw new Error(label + ' must be a name or schema.name.')
  return parts.map((part) => quoteIdent(assertIdentifier(part, label), driver)).join('.')
}

function normalizeEvents(events) {
  const list = Array.isArray(events) ? events : events === undefined ? [] : [events]
  const seen = []
  for (const event of list) {
    const text = String(event).toLowerCase()
    if (!EVENTS.includes(text)) throw new Error('events may only contain insert, update and delete.')
    if (!seen.includes(text)) seen.push(text)
  }
  if (seen.length === 0) throw new Error('events must contain at least one of insert, update and delete.')
  return seen
}

function normalizeTiming(timing) {
  const text = String(timing ?? 'before').toLowerCase().replaceAll(' ', '_')
  if (!TIMINGS.includes(text)) throw new Error('timing must be before, after or instead_of.')
  return text
}

function bodyOf(body) {
  const text = String(body ?? '').trim().replace(/;+$/, '').trim()
  if (text === '') throw new Error('body is required for SQLite and MySQL triggers.')
  return text
}

/**
 * Build a CREATE TRIGGER statement for one driver.
 *
 * SQLite and MySQL take an inline `body`; PostgreSQL needs an existing
 * trigger function (`functionName`) because its trigger bodies are functions.
 *
 * @param {object} options - trigger definition.
 * @returns {string} the DDL to run.
 */
export function buildCreateTrigger({ driver, name, table, timing, events, body, functionName, when }) {
  if (driver !== 'sqlite' && driver !== 'mysql' && driver !== 'postgresql') {
    throw new Error('unsupported driver: ' + String(driver))
  }
  assertIdentifier(name, 'name')
  const target = qualified(table, 'table', driver)
  const timingValue = normalizeTiming(timing)
  const eventList = normalizeEvents(events)
  const timingSql = timingValue === 'instead_of' ? 'INSTEAD OF' : timingValue.toUpperCase()
  const whenSql = typeof when === 'string' && when.trim() !== '' ? when.trim() : undefined

  if (driver === 'postgresql') {
    if (timingValue === 'instead_of') {
      // INSTEAD OF is only valid on views; PostgreSQL reports that itself.
    }
    if (typeof functionName !== 'string' || functionName.trim() === '') {
      throw new Error('PostgreSQL triggers need `function`: the trigger function to execute.')
    }
    const fn = qualified(functionName.trim(), 'function', 'postgresql')
    return (
      'CREATE TRIGGER ' + quoteIdent(name) + ' ' + timingSql + ' ' + eventList.join(' OR ').toUpperCase() +
      ' ON ' + target + ' FOR EACH ROW' +
      (whenSql !== undefined ? ' WHEN (' + whenSql + ')' : '') +
      ' EXECUTE FUNCTION ' + fn + '()'
    )
  }

  if (driver === 'mysql') {
    if (timingValue === 'instead_of') throw new Error('MySQL does not support INSTEAD OF triggers.')
    if (whenSql !== undefined) throw new Error('MySQL triggers do not support a WHEN clause.')
    return (
      'CREATE TRIGGER ' + quoteIdent(name, 'mysql') + ' ' + timingSql + ' ' +
      eventList.map((event) => event.toUpperCase()).join(' OR ') +
      ' ON ' + target + ' FOR EACH ROW ' + bodyOf(body)
    )
  }

  const inner = bodyOf(body)
  const bodyBlock = 'BEGIN\n' + inner + ';\nEND'
  return (
    'CREATE TRIGGER ' + quoteIdent(name) + ' ' + timingSql + ' ' +
    eventList.map((event) => event.toUpperCase()).join(' OR ') +
    ' ON ' + target + ' FOR EACH ROW' +
    (whenSql !== undefined ? ' WHEN ' + whenSql : '') +
    ' ' + bodyBlock
  )
}

/** Map one pg_trigger tgtype bitmask to our trigger shape. */
export function decodePostgresTriggerType(type) {
  const value = Number(type)
  const events = []
  if ((value & 4) !== 0) events.push('insert')
  if ((value & 16) !== 0) events.push('update')
  if ((value & 8) !== 0) events.push('delete')
  if ((value & 32) !== 0) events.push('truncate')
  const timing = (value & 64) !== 0 ? 'instead_of' : (value & 2) !== 0 ? 'before' : 'after'
  return { timing, events }
}

function trimBody(text, limit = 2000) {
  if (text === null || text === undefined) return undefined
  const value = String(text).replace(/\s+/g, ' ').trim()
  return value.length > limit ? value.slice(0, limit) + '…' : value
}

/**
 * Read trigger metadata for one table (or every table).
 *
 * @param {object} conn - open connection.
 * @param {string} driver - driver name.
 * @param {string} [table] - table to filter by.
 * @returns {Promise<Array<Record<string, unknown>>>} trigger rows.
 */
export async function listTriggers(conn, driver, table) {
  if (driver === 'sqlite') {
    const filter = table === undefined || table === '' ? '' : ' and tbl_name = ?'
    const params = table === undefined || table === '' ? [] : [table]
    const result = await conn.run(
      "select name, tbl_name as tableName, sql from sqlite_master where type = 'trigger' " + filter + ' order by name',
      params,
    )
    return result.rows.map((row) => {
      const sql = String(row.sql ?? '')
      const timingMatch = /\b(BEFORE|AFTER|INSTEAD\s+OF)\b/i.exec(sql)
      const timing = timingMatch === null ? undefined : timingMatch[1].toLowerCase().replace(/\s+/g, '_')
      const eventsMatch = /\b(?:BEFORE|AFTER|INSTEAD\s+OF)\s+(.+?)\s+ON\b/i.exec(sql)
      const events = eventsMatch === null
        ? []
        : eventsMatch[1].split(/\s+OR\s+/i).map((event) => event.trim().toLowerCase())
      return {
        name: row.name,
        table: row.tableName,
        timing,
        events,
        body: trimBody(sql),
      }
    })
  }

  if (driver === 'mysql') {
    const filter = table === undefined || table === '' ? '' : ' and event_object_table = ?'
    const params = table === undefined || table === '' ? [] : [table]
    const result = await conn.run(
      'select trigger_name as name, event_object_table as `table`, action_timing as timing, ' +
        'event_manipulation as eventName, action_statement as body, action_condition as `when` ' +
        'from information_schema.triggers where event_object_schema = database()' + filter +
        ' order by event_object_table, action_order',
      params,
    )
    const grouped = new Map()
    for (const row of result.rows) {
      const key = String(row.name)
      const entry = grouped.get(key) ?? {
        name: row.name,
        table: row.table,
        timing: String(row.timing ?? '').toLowerCase(),
        events: [],
        body: trimBody(row.body),
        ...(row.when === null || row.when === undefined ? {} : { when: trimBody(row.when) }),
      }
      const event = String(row.eventName ?? '').toLowerCase()
      if (event !== '' && !entry.events.includes(event)) entry.events.push(event)
      grouped.set(key, entry)
    }
    return [...grouped.values()]
  }

  if (driver === 'postgresql') {
    const filter = table === undefined || table === '' ? '' : ' and c.relname = $1'
    const params = table === undefined || table === '' ? [] : [table]
    const result = await conn.run(
      'select t.tgname as name, c.relname as "table", t.tgtype as type, ' +
        "pg_get_triggerdef(t.oid) as definition, " +
        'case when t.tgqual is null then null else pg_get_expr(t.tgqual, t.tgrelid) end as "when" ' +
        'from pg_trigger t join pg_class c on c.oid = t.tgrelid ' +
        'join pg_namespace n on n.oid = c.relnamespace ' +
        'where not t.tgisinternal and n.nspname = current_schema()' + filter +
        ' order by c.relname, t.tgname',
      params,
    )
    return result.rows.map((row) => {
      const decoded = decodePostgresTriggerType(row.type)
      return {
        name: row.name,
        table: row.table,
        timing: decoded.timing,
        events: decoded.events,
        body: trimBody(row.definition),
        ...(row.when === null || row.when === undefined ? {} : { when: trimBody(row.when) }),
      }
    })
  }

  throw new Error('unsupported driver: ' + String(driver))
}

/**
 * Build and run a DROP TRIGGER statement.
 *
 * @param {object} conn - open connection.
 * @param {string} driver - driver name.
 * @param {{ name: string, table?: string }} request - trigger to drop.
 * @returns {Promise<Record<string, unknown>>} execution counters.
 */
export async function dropTrigger(conn, driver, { name, table }) {
  assertIdentifier(name, 'name')
  if (driver === 'sqlite') return conn.run('DROP TRIGGER IF EXISTS ' + quoteIdent(name))
  if (driver === 'mysql') return conn.run('DROP TRIGGER IF EXISTS ' + quoteIdent(name, 'mysql'))
  if (driver === 'postgresql') {
    const target = qualified(table, 'table', driver)
    return conn.run('DROP TRIGGER IF EXISTS ' + quoteIdent(name) + ' ON ' + target)
  }
  throw new Error('unsupported driver: ' + String(driver))
}

/**
 * Enable or disable one PostgreSQL trigger. SQLite and MySQL have no
 * equivalent state; the caller reports that before reaching here.
 *
 * @param {object} conn - open connection.
 * @param {string} driver - driver name.
 * @param {{ name: string, table: string, enabled: boolean }} request - state change.
 * @returns {Promise<Record<string, unknown>>} execution counters.
 */
export async function setTriggerEnabled(conn, driver, { name, table, enabled }) {
  if (driver !== 'postgresql') throw new Error('enable/disable is only supported for PostgreSQL.')
  assertIdentifier(name, 'name')
  const target = qualified(table, 'table', driver)
  return conn.run(
    'ALTER TABLE ' + target + ' ' + (enabled ? 'ENABLE' : 'DISABLE') + ' TRIGGER ' + quoteIdent(name),
  )
}
