import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeIdentity, hashIdentity } from '../lib/access.js'
import { listEntryRow } from '../lib/instances.js'
import { assertLosslessJson, createHarness } from './helpers.mjs'

test('create opens a SQLite instance after one approval', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    assert.equal(opened.ok, true)
    assert.equal(opened.driver, 'sqlite')
    assert.match(opened.id, /^sql-/)
    assert.equal(opened.whitelisted, false)
    assert.equal(harness.approvals.length, 1)
    assert.equal(harness.approvals[0].toolName, 'sql_lifespan_control')
    assert.equal(harness.manager.list().length, 1)
  } finally {
    harness.cleanup()
  }
})

test('sql_status lists open instances and the access file', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const status = await harness.call('sql_status', { description: 'list instances' })
    assert.equal(status.value.count, 1)
    assert.equal(status.value.instances[0].id, opened.id)
    assert.equal(status.value.accessCount, 0)
    assert.equal(status.value.drivers.length, 3)
  } finally {
    harness.cleanup()
  }
})

test('sql_status rows omit undefined driver facts for a strict snapshot', () => {
  const base = {
    id: 'sql-7',
    driver: 'postgresql',
    target: 'postgresql://db.local:5432/app',
    label: 'postgresql · postgresql://db.local:5432/app',
    openedAt: '2026-12-13T00:00:00.000Z',
    hash: 'a'.repeat(64),
  }
  // PostgreSQL and MySQL connections have no rawTarget: DSH 0.3.0 rejects the
  // resulting `undefined` before it ever reaches JSON.stringify.
  const postgres = listEntryRow({ ...base, rawTarget: undefined }, true)
  assert.equal('rawTarget' in postgres, false)
  assert.equal(JSON.stringify(postgres).includes('undefined'), false)
  assertLosslessJson(postgres, 'sql_status.instances[0]')

  const sqlite = listEntryRow({ ...base, driver: 'sqlite', rawTarget: 'C:/work/test.db' }, false)
  assert.equal(sqlite.rawTarget, 'C:/work/test.db')
  assert.equal(sqlite.whitelisted, false)
})

test('remember then reopen needs no approval', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    assert.equal(harness.approvals.length, 1)
    const remembered = await harness.call('sql_access', { op: 'remember', instance: opened.id, description: 'remember this file' })
    assert.equal(remembered.value.ok, true)
    assert.equal(remembered.value.total, 1)
    assert.equal(harness.access.has(opened.identityHash), true)
    await harness.call('sql_lifespan_control', { op: 'close', id: opened.id, description: 'close test db' })
    const reopened = await harness.open({ op: 'open', file: 'test.db' })
    assert.equal(reopened.whitelisted, true)
    assert.equal(harness.approvals.length, 1)
  } finally {
    harness.cleanup()
  }
})

test('a rejected approval opens nothing', async () => {
  const harness = createHarness({ approval: 'rejected' })
  try {
    await assert.rejects(harness.open(), /approval outcome "rejected"/)
    assert.equal(harness.manager.list().length, 0)
  } finally {
    harness.cleanup()
  }
})

test('an unknown instance id is refused', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      harness.call('sql_query', { instance: 'sql-999', sql: 'select 1', description: 'probe' }),
      /No open instance/,
    )
  } finally {
    harness.cleanup()
  }
})

test('sql_access list and forget', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_access', { op: 'remember', instance: opened.id, description: 'remember' })
    const listed = await harness.call('sql_access', { op: 'list', description: 'list whitelist' })
    assert.equal(listed.value.total, 1)
    assert.equal(listed.value.entries[0].target.length > 0, true)
    const forgotten = await harness.call('sql_access', { op: 'forget', hash: opened.identityHash, description: 'forget' })
    assert.equal(forgotten.value.removed, true)
    assert.equal(harness.access.list().length, 0)
  } finally {
    harness.cleanup()
  }
})

test('closing an instance makes its id unusable', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const closed = await harness.call('sql_lifespan_control', { op: 'close', id: opened.id, description: 'close' })
    assert.equal(closed.value.ok, true)
    await assert.rejects(
      harness.call('sql_query', { instance: opened.id, sql: 'select 1', description: 'after close' }),
      /No open instance/,
    )
  } finally {
    harness.cleanup()
  }
})

test('create refuses an existing file and open refuses a missing one', async () => {
  const harness = createHarness()
  try {
    await harness.open()
    await assert.rejects(harness.open(), /already exists/)
    await assert.rejects(
      harness.call('sql_lifespan_control', { op: 'open', driver: 'sqlite', file: 'missing.db', description: 'missing' }),
      /No database file/,
    )
  } finally {
    harness.cleanup()
  }
})

test('a database path outside the sandbox is refused', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      harness.call('sql_lifespan_control', { op: 'create', driver: 'sqlite', file: '..\\escape.db', description: 'escape' }),
      /outside the sandbox/,
    )
  } finally {
    harness.cleanup()
  }
})

test('a URI path is refused', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(
      harness.call('sql_lifespan_control', { op: 'open', driver: 'sqlite', file: 'file:///tmp/x.db', description: 'uri' }),
      /URIs are not accepted|outside the sandbox|Colons/,
    )
  } finally {
    harness.cleanup()
  }
})

test('description is required on every tool', async () => {
  const harness = createHarness()
  try {
    await assert.rejects(harness.call('sql_status', {}), /description is required/)
    await assert.rejects(harness.call('sql_query', { instance: 'x', sql: 'select 1' }), /description is required/)
    await assert.rejects(harness.call('sql_access', { op: 'list' }), /description is required/)
  } finally {
    harness.cleanup()
  }
})

test('identity hashes are canonical across URL spelling', () => {
  const first = describeIdentity({ driver: 'mysql', baseUrl: 'MYSQL://Example.COM:3306/', username: 'app' })
  const second = describeIdentity({ driver: 'mysql', baseUrl: 'mysql://example.com:3306', username: 'app' })
  assert.equal(hashIdentity(first.identity), hashIdentity(second.identity))
  const other = describeIdentity({ driver: 'mysql', baseUrl: 'mysql://example.com:3306', username: 'other' })
  assert.notEqual(hashIdentity(first.identity), hashIdentity(other.identity))
  const pgA = describeIdentity({ driver: 'postgresql', baseUrl: 'postgresql://db.local:5432', username: 'u', database: 'a' })
  const pgB = describeIdentity({ driver: 'postgresql', baseUrl: 'postgresql://db.local:5432', username: 'u', database: 'b' })
  assert.notEqual(hashIdentity(pgA.identity), hashIdentity(pgB.identity))
})

test(':memory: works and stays private to the instance', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open({ file: ':memory:' })
    const created = await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table t (n integer); insert into t values (42);',
      description: 'seed memory db',
    })
    assert.equal(created.value.changes, 1)
    const queried = await harness.call('sql_query', { instance: opened.id, sql: 'select n from t', description: 'read memory db' })
    assert.deepEqual(queried.value.rows, [{ n: 42 }])
  } finally {
    harness.cleanup()
  }
})
