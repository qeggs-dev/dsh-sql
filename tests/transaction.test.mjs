/**
 * Cross-call transaction tests: the helper tracks state per connection object and
 * the registered sql_transaction tool drives it through a real SQLite instance.
 *
 * Writes that must stay inside the transaction go through the instance connection
 * directly: sql_exec (lib/ops.js) rolls back a transaction it finds open after a
 * script, so routing the writes through it would end the transaction being tested.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  beginTransaction,
  commitTransaction,
  isTransactionActive,
  rollbackTransaction,
} from '../lib/transaction.js'
import { createHarness } from './helpers.mjs'

async function openFixture(file = 'test.db') {
  const harness = createHarness()
  const opened = await harness.open({ file })
  await harness.call('sql_exec', {
    instance: opened.id,
    sql: 'create table items (id integer primary key, n integer)',
    description: 'create the transaction fixture table',
  })
  const conn = harness.manager.get(opened.id).conn
  const insert = (value) => conn.run('insert into items (n) values (?)', [value])
  const read = async () => {
    const result = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select n from items order by n',
      description: 'read the fixture rows',
    })
    return result.value.rows.map((row) => row.n)
  }
  return { harness, opened, conn, insert, read, cleanup: () => harness.cleanup() }
}

function transaction(harness, opened, args) {
  return harness.call('sql_transaction', {
    instance: opened.id,
    description: 'transaction test step',
    ...args,
  })
}

test('sql_transaction begin then rollback discards the write', async () => {
  const fixture = await openFixture()
  try {
    const begun = await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    assert.equal(begun.value.ok, true)
    assert.equal(begun.value.active, true)
    assert.deepEqual(begun.value.savepoints, [])
    assert.equal(begun.value.instance, fixture.opened.id)
    assert.equal(begun.value.driver, 'sqlite')
    assert.deepEqual(Object.keys(begun.value).sort(), ['active', 'driver', 'instance', 'ok', 'op', 'savepoints'])

    await fixture.insert(1)
    assert.deepEqual(await fixture.read(), [1])

    const rolled = await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.equal(rolled.value.ok, true)
    assert.equal(rolled.value.active, false)
    assert.deepEqual(rolled.value.savepoints, [])
    assert.deepEqual(await fixture.read(), [])
  } finally {
    fixture.cleanup()
  }
})

test('sql_transaction begin then commit keeps the write', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await fixture.insert(7)
    const committed = await transaction(fixture.harness, fixture.opened, { op: 'commit' })
    assert.equal(committed.value.ok, true)
    assert.equal(committed.value.active, false)
    assert.deepEqual(committed.value.savepoints, [])
    assert.deepEqual(await fixture.read(), [7])

    // The state was reset, so the next transaction can start on the same instance.
    const again = await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    assert.equal(again.value.active, true)
    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
  } finally {
    fixture.cleanup()
  }
})

test('a second begin fails while a transaction is active', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'begin' }),
      /already active/i,
    )
    // The rejected begin left the first transaction in place.
    const rolled = await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.equal(rolled.value.active, false)
  } finally {
    fixture.cleanup()
  }
})

test('savepoint + rollback_to discards only the later writes', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await fixture.insert(1)
    const created = await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'sp1' })
    assert.deepEqual(created.value.savepoints, ['sp1'])

    await fixture.insert(2)
    assert.deepEqual(await fixture.read(), [1, 2])

    const back = await transaction(fixture.harness, fixture.opened, { op: 'rollback_to', name: 'sp1' })
    assert.equal(back.value.active, true)
    // ROLLBACK TO keeps the savepoint itself, so it stays tracked.
    assert.deepEqual(back.value.savepoints, ['sp1'])
    assert.deepEqual(await fixture.read(), [1])

    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.deepEqual(await fixture.read(), [])
  } finally {
    fixture.cleanup()
  }
})

test('release removes the savepoint', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'a' })
    await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'b' })

    const releasedB = await transaction(fixture.harness, fixture.opened, { op: 'release', name: 'b' })
    assert.deepEqual(releasedB.value.savepoints, ['a'])
    const releasedA = await transaction(fixture.harness, fixture.opened, { op: 'release', name: 'a' })
    assert.deepEqual(releasedA.value.savepoints, [])
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'release', name: 'a' }),
      /No savepoint named "a"/,
    )

    // SQLite also releases every savepoint created after the named one.
    await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'c' })
    await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'd' })
    const releasedC = await transaction(fixture.harness, fixture.opened, { op: 'release', name: 'c' })
    assert.deepEqual(releasedC.value.savepoints, [])
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'rollback_to', name: 'd' }),
      /No savepoint named "d"/,
    )

    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
  } finally {
    fixture.cleanup()
  }
})

test('commit, rollback, savepoint and rollback_to need an active transaction', async () => {
  const fixture = await openFixture()
  try {
    for (const op of ['commit', 'rollback']) {
      await assert.rejects(
        transaction(fixture.harness, fixture.opened, { op }),
        /No transaction is active/,
        op + ' without begin must fail',
      )
    }
    for (const op of ['savepoint', 'rollback_to', 'release']) {
      await assert.rejects(
        transaction(fixture.harness, fixture.opened, { op, name: 'sp1' }),
        /No transaction is active/,
        op + ' without begin must fail',
      )
    }
  } finally {
    fixture.cleanup()
  }
})

test('savepoint names are validated and unique inside a transaction', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'savepoint' }),
      /name is required/,
    )
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: '1bad' }),
      /must match/,
    )
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'bad name' }),
      /must match/,
    )
    await transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'sp1' })
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'savepoint', name: 'sp1' }),
      /already exists/,
    )
    await assert.rejects(
      transaction(fixture.harness, fixture.opened, { op: 'explode' }),
      /op must be/,
    )
    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
  } finally {
    fixture.cleanup()
  }
})

test('transaction state is tracked per instance', async () => {
  const harness = createHarness()
  try {
    const first = await harness.open({ file: 'first.db' })
    const second = await harness.open({ file: 'second.db' })
    const onFirst = await harness.call('sql_transaction', { instance: first.id, op: 'begin', description: 'begin on the first instance' })
    const onSecond = await harness.call('sql_transaction', { instance: second.id, op: 'begin', description: 'begin on the second instance' })
    assert.equal(onFirst.value.active, true)
    assert.equal(onSecond.value.active, true)
    assert.notEqual(first.id, second.id)

    const rolled = await harness.call('sql_transaction', { instance: first.id, op: 'rollback', description: 'roll the first one back' })
    assert.equal(rolled.value.active, false)
    const committed = await harness.call('sql_transaction', { instance: second.id, op: 'commit', description: 'commit the second one' })
    assert.equal(committed.value.active, false)
  } finally {
    harness.cleanup()
  }
})

test('a transaction requires a description and echoes it as reason', async () => {
  const fixture = await openFixture()
  try {
    await assert.rejects(
      fixture.harness.call('sql_transaction', { instance: fixture.opened.id, op: 'begin' }),
      /description is required/,
    )
    const result = await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    assert.match(result.blocks[0].text, /^begin /)
    assert.match(result.blocks[0].text, /transaction active/)
    assert.match(result.blocks[0].text, /reason: transaction test step/)
    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
  } finally {
    fixture.cleanup()
  }
})

test('a statement that throws leaves the tracked state consistent', async () => {
  const connection = (failures) => {
    const calls = []
    return {
      calls,
      async run(sql) {
        calls.push(sql)
        if (failures[sql] !== undefined) throw new Error(failures[sql])
        return { columns: [], rows: [], changes: 0 }
      },
    }
  }

  // A rejected BEGIN must not mark the transaction active.
  const failingBegin = connection({ BEGIN: 'begin exploded' })
  await assert.rejects(beginTransaction(failingBegin), /begin exploded/)
  assert.equal(isTransactionActive(failingBegin), false)

  // A rejected COMMIT keeps the transaction active so it can be rolled back.
  const failingCommit = connection({ COMMIT: 'commit exploded' })
  await beginTransaction(failingCommit)
  await assert.rejects(commitTransaction(failingCommit), /commit exploded/)
  assert.equal(isTransactionActive(failingCommit), true)
  await rollbackTransaction(failingCommit)
  assert.equal(isTransactionActive(failingCommit), false)

  // A rejected ROLLBACK drops the state: the server already ended the transaction.
  const failingRollback = connection({ ROLLBACK: 'rollback exploded' })
  await beginTransaction(failingRollback)
  await assert.rejects(rollbackTransaction(failingRollback), /rollback exploded/)
  assert.equal(isTransactionActive(failingRollback), false)
})

test('sql_exec joins an open sql_transaction instead of rolling it back', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await fixture.harness.call('sql_exec', {
      instance: fixture.opened.id,
      sql: 'insert into items (n) values (?)',
      params: [5],
      description: 'insert inside the cross-call transaction',
    })
    assert.deepEqual(await fixture.read(), [5])
    const rolled = await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.equal(rolled.value.active, false)
    assert.deepEqual(await fixture.read(), [])
  } finally {
    fixture.cleanup()
  }
})

test('sql_exec multi-statement scripts do not wrap an open transaction', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await fixture.harness.call('sql_exec', {
      instance: fixture.opened.id,
      sql: 'insert into items (n) values (1); insert into items (n) values (2);',
      description: 'multi-statement script inside the transaction',
    })
    assert.deepEqual(await fixture.read(), [1, 2])
    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.deepEqual(await fixture.read(), [])
  } finally {
    fixture.cleanup()
  }
})

test('sql_exec COMMIT clears the tracked transaction', async () => {
  const fixture = await openFixture()
  try {
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await fixture.harness.call('sql_exec', {
      instance: fixture.opened.id,
      sql: 'insert into items (n) values (7); commit;',
      description: 'commit through sql_exec',
    })
    const state = fixture.harness.manager.get(fixture.opened.id).conn
    assert.equal(isTransactionActive(state), false)
    await transaction(fixture.harness, fixture.opened, { op: 'begin' })
    await transaction(fixture.harness, fixture.opened, { op: 'rollback' })
    assert.deepEqual(await fixture.read(), [7])
  } finally {
    fixture.cleanup()
  }
})
