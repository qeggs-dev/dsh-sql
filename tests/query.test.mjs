import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from './helpers.mjs'

async function seed(harness) {
  const opened = await harness.open()
  await harness.call('sql_exec', {
    instance: opened.id,
    sql:
      "create table parent (id integer primary key, name text not null);" +
      "create table child (id integer primary key, parent_id integer references parent(id), note text);" +
      "create index child_parent on child(parent_id);" +
      "insert into parent (name) values ('alpha'), ('beta');" +
      "insert into child (parent_id, note) values (1, 'one'), (2, 'two');",
    description: 'seed schema and rows',
  })
  return opened
}

test('sql_exec creates schema and reports changes and rows', async () => {
  const harness = createHarness()
  try {
    const opened = await seed(harness)
    const inserted = await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'insert into parent (name) values (?)',
      params: ['gamma'],
      description: 'insert parent row',
    })
    assert.equal(inserted.value.changes, 1)
    assert.equal(typeof inserted.value.lastInsertRowid, 'number')
    const selected = await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'select id, name from parent order by id',
      description: 'select through exec',
    })
    assert.deepEqual(selected.value.columns, ['id', 'name'])
    assert.equal(selected.value.rows.length, 3)
  } finally {
    harness.cleanup()
  }
})

test('named and positional parameters bind', async () => {
  const harness = createHarness()
  try {
    const opened = await seed(harness)
    const named = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select name from parent where id = :id',
      params: { id: 2 },
      description: 'named binding',
    })
    assert.deepEqual(named.value.rows, [{ name: 'beta' }])
    const positional = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select name from parent where id = ?',
      params: [1],
      description: 'positional binding',
    })
    assert.deepEqual(positional.value.rows, [{ name: 'alpha' }])
  } finally {
    harness.cleanup()
  }
})

test('sql_query runs writes, PRAGMA and multi-statement scripts', async () => {
  const harness = createHarness()
  try {
    const opened = await seed(harness)
    const deleted = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'delete from child',
      description: 'delete through sql_query',
    })
    assert.equal(deleted.value.changes, 2)

    const pragma = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'pragma journal_mode = wal',
      description: 'pragma assignment through sql_query',
    })
    assert.equal(pragma.value.rows.length, 1)

    const multi = await harness.call('sql_query', {
      instance: opened.id,
      sql: "insert into parent (name) values ('gamma'); select id, name from parent order by id;",
      description: 'multi-statement through sql_query',
    })
    assert.equal(multi.value.statements, 2)
    assert.equal(multi.value.rows.length, 3)
    assert.deepEqual(multi.value.columns, ['id', 'name'])

    const ddl = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'create table extra (n integer)',
      description: 'ddl through sql_query',
    })
    assert.equal(ddl.value.changes, 0)
    assert.deepEqual(ddl.value.columns, [])
  } finally {
    harness.cleanup()
  }
})

test('row caps truncate the result', async () => {
  const harness = createHarness({ config: { maxRows: 2 } })
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table t (n integer); insert into t values (1),(2),(3),(4);',
      description: 'seed rows',
    })
    const result = await harness.call('sql_query', { instance: opened.id, sql: 'select n from t order by n', description: 'capped read' })
    assert.equal(result.value.rowCount, 2)
    assert.equal(result.value.truncated, true)
  } finally {
    harness.cleanup()
  }
})

test('duplicate column names stay distinct', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const result = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select 1 as a, 2 as a',
      description: 'duplicate columns',
    })
    assert.deepEqual(result.value.columns, ['a', 'a_2'])
    assert.deepEqual(result.value.rows, [{ a: 1, a_2: 2 }])
  } finally {
    harness.cleanup()
  }
})

test('BLOBs and large integers are JSON-safe', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: "create table t (b blob, n integer); insert into t values (X'00ff', 9007199254740993);",
      description: 'blob and big integer',
    })
    const result = await harness.call('sql_query', { instance: opened.id, sql: 'select b, n from t', description: 'read blob' })
    const row = result.value.rows[0]
    assert.deepEqual(row.b, { $blob: 'AP8=', $bytes: 2, $truncated: false })
    assert.equal(row.n, '9007199254740993')
  } finally {
    harness.cleanup()
  }
})

test('sql_schema returns columns, indexes, foreign keys and triggers', async () => {
  const harness = createHarness()
  try {
    const opened = await seed(harness)
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create trigger child_ai after insert on child begin update child set note = note where id = new.id; end;',
      description: 'add trigger',
    })
    const schema = await harness.call('sql_schema', { instance: opened.id, table: 'child', description: 'child schema' })
    const object = schema.value.objects[0]
    assert.equal(object.type, 'table')
    assert.equal(object.columns.some((column) => column.name === 'parent_id'), true)
    assert.equal(object.indexes.some((index) => index.name === 'child_parent'), true)
    assert.deepEqual(object.foreignKeys, [{ from: 'parent_id', table: 'parent', to: 'id' }])
    assert.deepEqual(object.triggers, ['child_ai'])
  } finally {
    harness.cleanup()
  }
})

test('sql_script apply, dump, export and import round-trip', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const script = join(harness.root, 'schema.sql')
    writeFileSync(script, "create table t (id integer primary key, name text);\ninsert into t (name) values ('a'), ('b');", 'utf8')
    const applied = await harness.call('sql_script', {
      instance: opened.id,
      op: 'apply',
      file: 'schema.sql',
      description: 'apply schema script',
    })
    assert.equal(applied.value.statements, 2)

    const dump = await harness.call('sql_script', {
      instance: opened.id,
      op: 'dump',
      file: 'dump.sql',
      include: 'all',
      description: 'dump database',
    })
    assert.equal(dump.value.ok, true)
    const dumpText = readFileSync(join(harness.root, 'dump.sql'), 'utf8')
    assert.match(dumpText, /CREATE TABLE/)
    assert.match(dumpText, /INSERT INTO/)

    const exported = await harness.call('sql_script', {
      instance: opened.id,
      op: 'export',
      file: 'rows.json',
      sql: 'select id, name from t order by id',
      format: 'json',
      description: 'export rows',
    })
    assert.equal(exported.value.rows, 2)
    const exportedRows = JSON.parse(readFileSync(join(harness.root, 'rows.json'), 'utf8'))
    assert.deepEqual(exportedRows[1], { id: 2, name: 'b' })

    const csv = await harness.call('sql_script', {
      instance: opened.id,
      op: 'export',
      file: 'rows.csv',
      sql: 'select id, name from t order by id',
      description: 'export csv',
    })
    assert.equal(csv.value.format, 'csv')
    assert.match(readFileSync(join(harness.root, 'rows.csv'), 'utf8'), /^id,name/m)

    writeFileSync(join(harness.root, 'import.json'), JSON.stringify([{ name: 'c' }, { name: 'd' }]), 'utf8')
    const imported = await harness.call('sql_script', {
      instance: opened.id,
      op: 'import',
      file: 'import.json',
      table: 't',
      description: 'import rows',
    })
    assert.equal(imported.value.rows, 2)
    const count = await harness.call('sql_query', { instance: opened.id, sql: 'select count(*) as n from t', description: 'count rows' })
    assert.equal(count.value.rows[0].n, 4)
  } finally {
    harness.cleanup()
  }
})

test('sql_admin runs checks and writes a backup', async () => {
  const harness = createHarness()
  try {
    const opened = await seed(harness)
    const integrity = await harness.call('sql_admin', { instance: opened.id, op: 'integrity_check', description: 'integrity' })
    assert.equal(integrity.value.ok, true)
    const checks = await harness.call('sql_admin', { instance: opened.id, op: 'foreign_key_check', description: 'fk check' })
    assert.equal(checks.value.ok, true)
    await harness.call('sql_admin', { instance: opened.id, op: 'analyze', description: 'analyze' })
    await harness.call('sql_admin', { instance: opened.id, op: 'vacuum', description: 'vacuum' })
    const backup = await harness.call('sql_admin', {
      instance: opened.id,
      op: 'backup',
      target: 'backup.db',
      description: 'backup database',
    })
    assert.equal(backup.value.ok, true)
    assert.equal(backup.value.bytes > 0, true)
  } finally {
    harness.cleanup()
  }
})

test('a failing script rolls back its transaction', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', { instance: opened.id, sql: 'create table t (n integer)', description: 'create table' })
    await assert.rejects(
      harness.call('sql_exec', {
        instance: opened.id,
        sql: 'insert into t values (1); insert into missing values (2);',
        description: 'failing script',
      }),
    )
    const after = await harness.call('sql_query', { instance: opened.id, sql: 'select count(*) as n from t', description: 'count after rollback' })
    assert.equal(after.value.rows[0].n, 0)
  } finally {
    harness.cleanup()
  }
})

test('a script that leaves a transaction open is rolled back', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', { instance: opened.id, sql: 'create table t (n integer)', description: 'create table' })
    const result = await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'begin; insert into t values (1);',
      description: 'open transaction',
    })
    assert.equal(result.value.closedOpenTransaction, true)
    const after = await harness.call('sql_query', { instance: opened.id, sql: 'select count(*) as n from t', description: 'count after open transaction' })
    assert.equal(after.value.rows[0].n, 0)
  } finally {
    harness.cleanup()
  }
})

test('a read-only SQLite instance refuses writes', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_lifespan_control', { op: 'close', id: opened.id, description: 'close before readonly open' })
    const readonly = await harness.call('sql_lifespan_control', {
      op: 'open',
      driver: 'sqlite',
      file: 'test.db',
      readOnly: true,
      description: 'open readonly',
    })
    const read = await harness.call('sql_query', { instance: readonly.value.id, sql: 'select 1 as n', description: 'readonly read' })
    assert.deepEqual(read.value.rows, [{ n: 1 }])
    await assert.rejects(
      harness.call('sql_exec', { instance: readonly.value.id, sql: 'create table x (n integer)', description: 'readonly write' }),
      /read-only|readonly/i,
    )
  } finally {
    harness.cleanup()
  }
})

test('missing tables and syntax errors are reported clearly', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await assert.rejects(
      harness.call('sql_query', { instance: opened.id, sql: 'select * from nope', description: 'missing table' }),
      /no such table/i,
    )
    await assert.rejects(
      harness.call('sql_exec', { instance: opened.id, sql: 'selec 1', description: 'syntax error' }),
      /syntax error/i,
    )
  } finally {
    harness.cleanup()
  }
})
