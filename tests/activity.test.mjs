import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerActivityTool } from '../lib/tool-activity.js'
import { createHarness } from './helpers.mjs'

/** Register sql_activity against one mocked instance, with no server needed. */
function mockActivity(entry) {
  const definitions = new Map()
  const manager = {
    get(id) {
      if (String(id) !== entry.id) throw new Error('No open instance with id "' + id + '".')
      return entry
    },
  }
  registerActivityTool((definition) => definitions.set(definition.name, definition), { manager })
  return { definition: definitions.get('sql_activity') }
}

test('sql_activity list on SQLite returns one informational row', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const listed = await harness.call('sql_activity', {
      instance: opened.id,
      op: 'list',
      description: 'inspect local sessions',
    })
    assert.equal(listed.value.op, 'list')
    assert.equal(listed.value.instance, opened.id)
    assert.equal(listed.value.driver, 'sqlite')
    assert.equal(listed.value.ok, true)
    assert.equal(listed.value.processes.length, 1)
    assert.equal(listed.value.processes[0].id, 'local')
    assert.equal(listed.value.processes[0].driver, 'sqlite')
    assert.match(listed.value.processes[0].note, /no server-side sessions/)
    assert.match(listed.blocks[0].text, /reason: inspect local sessions/)
  } finally {
    harness.cleanup()
  }
})

test('sql_activity kill on SQLite rejects as not supported', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await assert.rejects(
      harness.call('sql_activity', { instance: opened.id, op: 'kill', id: 1, description: 'end local session' }),
      /not supported for SQLite/,
    )
    await assert.rejects(
      harness.call('sql_activity', { instance: opened.id, op: 'kill', description: 'end local session without id' }),
      /not supported for SQLite/,
    )
  } finally {
    harness.cleanup()
  }
})

test('sql_activity rejects an unknown instance', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      harness.call('sql_activity', { instance: 'sql-999', op: 'list', description: 'probe an unknown instance' }),
      /No open instance/,
    )
  } finally {
    harness.cleanup()
  }
})

test('sql_activity requires description', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(harness.call('sql_activity', { op: 'list' }), /description is required/)
  } finally {
    harness.cleanup()
  }
})

test('sql_activity only marks list as concurrency-safe', async () => {
  const harness = createHarness()
  try {
    const definition = harness.definitions.get('sql_activity')
    assert.equal(definition.isConcurrencySafe({ op: 'list' }), true)
    assert.equal(definition.isConcurrencySafe({ op: 'kill' }), false)
  } finally {
    harness.cleanup()
  }
})

test('sql_activity list on MySQL reads the processlist and caps info', async () => {
  const calls = []
  const rows = [
    { id: 1, user: 'app', host: 'localhost', db: 'app', command: 'Query', time: 0, state: null, info: 'select 1' },
    { id: 2, user: 'app', host: 'localhost', db: 'app', command: 'Sleep', time: 9, state: '', info: 'x'.repeat(400) },
  ]
  const entry = {
    id: 'sql-mysql',
    driver: 'mysql',
    target: 'db.local:3306/app',
    conn: {
      async run(sql, params) {
        calls.push({ sql, params })
        return { columns: ['id'], rows, changes: 0 }
      },
    },
  }
  const { definition } = mockActivity(entry)
  const value = await definition.execute({ instance: entry.id, op: 'list', description: 'mock MySQL processlist' }, {})
  assert.match(calls[0].sql, /from information_schema\.processlist order by id/)
  assert.equal(value.processes.length, 2)
  assert.equal(value.processes[1].info.length, 300)
  assert.equal(value.processes[1].info, 'x'.repeat(300))
})

test('sql_activity kill on MySQL interpolates only a validated integer', async () => {
  const calls = []
  const entry = {
    id: 'sql-mysql',
    driver: 'mysql',
    target: 'db.local:3306/app',
    conn: {
      async run(sql, params) {
        calls.push({ sql, params })
        return { columns: [], rows: [], changes: 0 }
      },
    },
  }
  const { definition } = mockActivity(entry)
  const killed = await definition.execute({ instance: entry.id, op: 'kill', id: 42, description: 'end MySQL session' }, {})
  assert.equal(killed.ok, true)
  assert.equal(killed.killed, true)
  assert.equal(killed.id, 42)
  assert.deepEqual(calls, [{ sql: 'KILL 42', params: undefined }])

  const numericString = await definition.execute({ instance: entry.id, op: 'kill', id: '7', description: 'end MySQL session' }, {})
  assert.equal(numericString.id, 7)
  assert.equal(calls[1].sql, 'KILL 7')

  const before = calls.length
  await assert.rejects(
    definition.execute({ instance: entry.id, op: 'kill', id: '42; drop table x', description: 'inject' }, {}),
    /positive integer/,
  )
  await assert.rejects(
    definition.execute({ instance: entry.id, op: 'kill', id: 0, description: 'zero id' }, {}),
    /positive integer/,
  )
  await assert.rejects(
    definition.execute({ instance: entry.id, op: 'kill', description: 'missing id' }, {}),
    /kill needs id/,
  )
  assert.equal(calls.length, before)
})

test('sql_activity on PostgreSQL reads pg_stat_activity and binds ids', async () => {
  const calls = []
  const sessions = [
    {
      pid: 7,
      usename: 'app',
      datname: 'app',
      state: 'active',
      wait_event_type: null,
      wait_event: null,
      query_start: '2026-01-01T00:00:00.000Z',
      query: 'select 1',
    },
  ]
  const entry = {
    id: 'sql-pg',
    driver: 'postgresql',
    target: 'db.local:5432/app',
    conn: {
      async run(sql, params) {
        calls.push({ sql, params })
        if (/pg_stat_activity/.test(sql)) return { columns: ['pid'], rows: sessions, changes: 0 }
        if (/pg_terminate_backend/.test(sql)) {
          return { columns: ['pg_terminate_backend'], rows: [{ pg_terminate_backend: true }], changes: 0 }
        }
        return { columns: ['pg_cancel_backend'], rows: [{ pg_cancel_backend: true }], changes: 0 }
      },
    },
  }
  const { definition } = mockActivity(entry)
  const listed = await definition.execute({ instance: entry.id, op: 'list', description: 'mock PostgreSQL activity' }, {})
  assert.match(calls[0].sql, /from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid\(\) order by pid/)
  assert.match(calls[0].sql, /left\(query, 300\) as query/)
  assert.equal(listed.processes.length, 1)

  const cancelled = await definition.execute({ instance: entry.id, op: 'kill', id: 7, description: 'cancel backend' }, {})
  assert.deepEqual(calls[1], { sql: 'select pg_cancel_backend(?)', params: [7] })
  assert.equal(cancelled.killed, true)

  const terminated = await definition.execute(
    { instance: entry.id, op: 'kill', id: 7, terminate: true, description: 'terminate backend' },
    {},
  )
  assert.deepEqual(calls[2], { sql: 'select pg_terminate_backend(?)', params: [7] })
  assert.equal(terminated.killed, true)
})
