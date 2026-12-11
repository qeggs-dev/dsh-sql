import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCreateTrigger, decodePostgresTriggerType } from '../lib/triggers.js'
import { createHarness } from './helpers.mjs'

test('buildCreateTrigger builds dialect-correct DDL', () => {
  const sqlite = buildCreateTrigger({
    driver: 'sqlite',
    name: 'items_ai',
    table: 'items',
    timing: 'after',
    events: ['insert', 'update'],
    body: 'insert into audit (item_id) values (new.id)',
    when: 'new.id > 0',
  })
  assert.match(sqlite, /^CREATE TRIGGER "items_ai" AFTER INSERT OR UPDATE ON "items" FOR EACH ROW WHEN new\.id > 0 BEGIN/)
  assert.match(sqlite, /END$/)

  const mysql = buildCreateTrigger({
    driver: 'mysql',
    name: 'items_ai',
    table: 'items',
    timing: 'before',
    events: ['insert'],
    body: 'SET NEW.created_at = NOW()',
  })
  assert.equal(
    mysql,
    'CREATE TRIGGER `items_ai` BEFORE INSERT ON `items` FOR EACH ROW SET NEW.created_at = NOW()',
  )

  const postgres = buildCreateTrigger({
    driver: 'postgresql',
    name: 'items_ai',
    table: 'items',
    timing: 'after',
    events: ['insert'],
    functionName: 'public.audit_items',
  })
  assert.equal(
    postgres,
    'CREATE TRIGGER "items_ai" AFTER INSERT ON "items" FOR EACH ROW EXECUTE FUNCTION "public"."audit_items"()',
  )
})

test('buildCreateTrigger rejects invalid definitions', () => {
  assert.throws(
    () => buildCreateTrigger({ driver: 'sqlite', name: 't', table: 'items', events: [] }),
    /at least one/,
  )
  assert.throws(
    () => buildCreateTrigger({ driver: 'sqlite', name: 'bad name', table: 'items', events: ['insert'], body: 'select 1' }),
    /simple identifier/,
  )
  assert.throws(
    () => buildCreateTrigger({ driver: 'postgresql', name: 't', table: 'items', events: ['insert'] }),
    /need `function`/,
  )
  assert.throws(
    () => buildCreateTrigger({ driver: 'mysql', name: 't', table: 'items', events: ['insert'], timing: 'instead_of', body: 'select 1' }),
    /INSTEAD OF/,
  )
  assert.throws(
    () => buildCreateTrigger({ driver: 'mysql', name: 't', table: 'items', events: ['insert'], body: 'select 1', when: '1' }),
    /WHEN/,
  )
  assert.throws(
    () => buildCreateTrigger({ driver: 'sqlite', name: 't', table: 'items', events: ['truncate'], body: 'select 1' }),
    /insert, update and delete/,
  )
})

test('decodePostgresTriggerType reads timing and events', () => {
  assert.deepEqual(decodePostgresTriggerType(2 | 4), { timing: 'before', events: ['insert'] })
  assert.deepEqual(decodePostgresTriggerType(4 | 16 | 8), { timing: 'after', events: ['insert', 'update', 'delete'] })
  assert.deepEqual(decodePostgresTriggerType(64 | 4), { timing: 'instead_of', events: ['insert'] })
})

test('sql_trigger creates, lists and drops a SQLite trigger', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table items (id integer primary key, n integer); create table audit (item_id integer);',
      description: 'trigger fixture tables',
    })
    const created = await harness.call('sql_trigger', {
      instance: opened.id,
      op: 'create',
      name: 'items_ai',
      table: 'items',
      timing: 'after',
      events: ['insert'],
      body: 'insert into audit (item_id) values (new.id)',
      description: 'create audit trigger',
    })
    assert.equal(created.value.ok, true)
    assert.match(created.value.sql, /CREATE TRIGGER "items_ai" AFTER INSERT/)

    await harness.call('sql_exec', { instance: opened.id, sql: 'insert into items (n) values (7)', description: 'fire the trigger' })
    const audit = await harness.call('sql_query', { instance: opened.id, sql: 'select item_id from audit', description: 'read audit rows' })
    assert.deepEqual(audit.value.rows, [{ item_id: 1 }])

    const listed = await harness.call('sql_trigger', { instance: opened.id, op: 'list', table: 'items', description: 'list triggers' })
    assert.equal(listed.value.triggers.length, 1)
    assert.equal(listed.value.triggers[0].name, 'items_ai')
    assert.equal(listed.value.triggers[0].timing, 'after')
    assert.deepEqual(listed.value.triggers[0].events, ['insert'])

    const dropped = await harness.call('sql_trigger', {
      instance: opened.id,
      op: 'drop',
      name: 'items_ai',
      description: 'drop audit trigger',
    })
    assert.equal(dropped.value.ok, true)
    const after = await harness.call('sql_trigger', { instance: opened.id, op: 'list', description: 'list after drop' })
    assert.equal(after.value.triggers.length, 0)

    await assert.rejects(
      harness.call('sql_trigger', { instance: opened.id, op: 'enable', name: 'items_ai', table: 'items', description: 'sqlite enable' }),
      /only supported for PostgreSQL/,
    )
  } finally {
    harness.cleanup()
  }
})

test('sql_trigger raw runs arbitrary trigger DDL', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table items2 (id integer primary key); create table audit2 (item_id integer);',
      description: 'raw trigger fixture',
    })
    const created = await harness.call('sql_trigger', {
      instance: opened.id,
      op: 'raw',
      sql: 'create trigger items2_ai after insert on items2 begin insert into audit2 (item_id) values (new.id); end;',
      description: 'raw trigger ddl',
    })
    assert.equal(created.value.ok, true)
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'insert into items2 (id) values (1);',
      description: 'fire raw trigger',
    })
    const audit = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select item_id from audit2',
      description: 'read raw trigger audit',
    })
    assert.deepEqual(audit.value.rows, [{ item_id: 1 }])
  } finally {
    harness.cleanup()
  }
})
