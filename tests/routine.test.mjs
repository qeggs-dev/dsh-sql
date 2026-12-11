import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertRoutineName, buildCreateRoutine, buildDropRoutine, listRoutines } from '../lib/routines.js'
import { createHarness } from './helpers.mjs'

test('buildCreateRoutine builds CREATE OR REPLACE FUNCTION DDL', () => {
  assert.equal(
    buildCreateRoutine({
      name: 'add',
      arguments: 'a integer, b integer',
      returns: 'integer',
      language: 'sql',
      body: 'SELECT a + b',
    }),
    'CREATE OR REPLACE FUNCTION "add"(a integer, b integer) RETURNS integer LANGUAGE sql AS $$SELECT a + b$$',
  )

  assert.equal(
    buildCreateRoutine({ name: 'public.add', body: 'SELECT a + b' }),
    'CREATE OR REPLACE FUNCTION "public"."add"() RETURNS void LANGUAGE plpgsql AS $$SELECT a + b$$',
  )

  assert.equal(
    buildCreateRoutine({ name: 'noop', body: 'BEGIN\n  NULL;\nEND;' }),
    'CREATE OR REPLACE FUNCTION "noop"() RETURNS void LANGUAGE plpgsql AS $$BEGIN\n  NULL;\nEND;$$',
  )

  assert.equal(
    buildCreateRoutine({ name: 'f', body: 'SELECT 1', replace: false }),
    'CREATE FUNCTION "f"() RETURNS void LANGUAGE plpgsql AS $$SELECT 1$$',
  )
})

test('assertRoutineName accepts simple and schema-qualified names only', () => {
  assert.equal(assertRoutineName(' add '), 'add')
  assert.equal(assertRoutineName('public.add'), 'public.add')
  assert.equal(assertRoutineName('app_1.fn$2'), 'app_1.fn$2')
  assert.throws(() => assertRoutineName(''), /name is required/)
  assert.throws(() => assertRoutineName('bad name'), /simple identifier/)
  assert.throws(() => assertRoutineName('a.b.c'), /schema\.name/)
  assert.throws(() => assertRoutineName('public.'), /simple identifier/)
  assert.throws(() => assertRoutineName('x"y'), /simple identifier/)
  assert.throws(() => assertRoutineName('add; drop table t'), /simple identifier/)
})

test('buildCreateRoutine rejects invalid definitions', () => {
  assert.throws(() => buildCreateRoutine({ body: 'SELECT 1' }), /name is required/)
  assert.throws(() => buildCreateRoutine({ name: 'bad name', body: 'SELECT 1' }), /simple identifier/)
  assert.throws(
    () => buildCreateRoutine({ name: 'f', arguments: 'a integer; DROP TABLE t', body: 'SELECT 1' }),
    /arguments must not contain ";"/
  )
  assert.throws(
    () => buildCreateRoutine({ name: 'f', arguments: 'a integer -- oops', body: 'SELECT 1' }),
    /arguments must not contain "--"/
  )
  assert.throws(
    () => buildCreateRoutine({ name: 'f', returns: '/* broken', body: 'SELECT 1' }),
    /returns must not contain "\/\*"/
  )
  assert.throws(
    () => buildCreateRoutine({ name: 'f', language: 'plpgsql */', body: 'SELECT 1' }),
    /language must not contain "\*\/"/
  )
  assert.throws(() => buildCreateRoutine({ name: 'f', returns: '', body: 'SELECT 1' }), /returns must not be empty/)
  assert.throws(() => buildCreateRoutine({ name: 'f', arguments: 42, body: 'SELECT 1' }), /arguments must be a string/)
  assert.throws(() => buildCreateRoutine({ name: 'f' }), /body is required/)
  assert.throws(() => buildCreateRoutine({ name: 'f', body: '   ' }), /body is required/)
  assert.throws(() => buildCreateRoutine({ name: 'f', body: 42 }), /body must be a string/)
  assert.throws(
    () => buildCreateRoutine({ name: 'f', body: 'SELECT $$nested$$' }),
    /dollar-quote delimiter/
  )
})

test('buildDropRoutine builds DROP FUNCTION with identity arguments', () => {
  assert.equal(buildDropRoutine({ name: 'add', arguments: 'integer, integer' }), 'DROP FUNCTION IF EXISTS "add"(integer, integer)')
  assert.equal(buildDropRoutine({ name: 'public.add', arguments: '' }), 'DROP FUNCTION IF EXISTS "public"."add"()')
  assert.equal(buildDropRoutine({ name: 'add', ifExists: false }), 'DROP FUNCTION "add"()')
  assert.equal(buildDropRoutine({ name: 'add', kind: 'procedure' }), 'DROP PROCEDURE IF EXISTS "add"()')
  assert.equal(buildDropRoutine({ name: 'add', kind: 'routine' }), 'DROP ROUTINE IF EXISTS "add"()')
  assert.throws(() => buildDropRoutine({ name: 'add', kind: 'table' }), /kind must be/)
  assert.throws(
    () => buildDropRoutine({ name: 'add', arguments: 'integer); DROP TABLE t; --' }),
    /arguments must not contain ";/
  )
  assert.throws(() => buildDropRoutine({}), /name is required/)
})

test('listRoutines reads pg_proc and maps the routine shape', async () => {
  const queries = []
  const conn = {
    async run(sql) {
      queries.push(sql)
      return {
        columns: ['name', 'kind', 'arguments', 'returns', 'language'],
        rows: [
          { name: 'add', kind: 'f', arguments: 'a integer, b integer', returns: 'integer', language: 'sql' },
          { name: 'purge', kind: 'p', arguments: '', returns: null, language: 'plpgsql' },
        ],
        changes: 0,
      }
    },
  }

  const routines = await listRoutines(conn)

  assert.equal(queries.length, 1)
  assert.match(queries[0], /from pg_proc p join pg_namespace n/)
  assert.match(queries[0], /current_schema\(\)/)
  assert.match(queries[0], /prokind in \('f', 'p'\)/)
  assert.match(queries[0], /pg_get_function_identity_arguments\(p\.oid\)/)
  assert.match(queries[0], /pg_get_function_result\(p\.oid\)/)
  assert.match(queries[0], /order by p\.proname/)
  assert.deepEqual(routines, [
    { name: 'add', kind: 'function', arguments: 'a integer, b integer', returns: 'integer', language: 'sql' },
    { name: 'purge', kind: 'procedure', arguments: '', returns: null, language: 'plpgsql' },
  ])
})

test('sql_routine is registered with per-op concurrency safety and renders results', () => {
  const harness = createHarness()
  try {
    const definition = harness.definitions.get('sql_routine')
    assert.ok(definition, 'sql_routine is registered')
    assert.equal(definition.isConcurrencySafe({ op: 'list' }), true)
    assert.equal(definition.isConcurrencySafe({ op: 'create' }), false)
    assert.equal(definition.isConcurrencySafe({ op: 'drop' }), false)

    const listValue = {
      instance: 'sql-1',
      driver: 'postgresql',
      op: 'list',
      ok: true,
      routines: [{ name: 'add', kind: 'function', arguments: 'a integer', returns: 'integer', language: 'sql' }],
    }
    const listBlocks = definition.output.render({ op: 'list', description: 'list routines' }, listValue)
    assert.equal(listBlocks.length, 1)
    assert.match(listBlocks[0].text, /sql-1 \[postgresql\]: 1 routine\(s\)/)
    assert.match(listBlocks[0].text, /- function add\(a integer\) returns integer \[sql\]/)
    assert.match(listBlocks[0].text, /reason: list routines/)

    const createBlocks = definition.output.render(
      { op: 'create', description: 'create add' },
      { instance: 'sql-1', driver: 'postgresql', op: 'create', ok: true, name: 'add', sql: 'CREATE OR REPLACE FUNCTION "add"()' },
    )
    assert.match(createBlocks[0].text, /create add @ sql-1 \[postgresql\]: done/)
    assert.match(createBlocks[0].text, /CREATE OR REPLACE FUNCTION "add"\(\)/)
    assert.match(createBlocks[0].text, /reason: create add/)
  } finally {
    harness.cleanup()
  }
})

test('sql_routine rejects non-PostgreSQL instances', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    assert.equal(opened.driver, 'sqlite')

    await assert.rejects(
      harness.call('sql_routine', { instance: opened.id, op: 'list', description: 'list routines on SQLite' }),
      /sql_routine is only supported for PostgreSQL/,
    )
    await assert.rejects(
      harness.call('sql_routine', { instance: opened.id, op: 'create', name: 'f', body: 'SELECT 1', description: 'create on SQLite' }),
      /only supported for PostgreSQL/,
    )
    await assert.rejects(
      harness.call('sql_routine', { instance: opened.id, op: 'drop', name: 'f', description: 'drop on SQLite' }),
      /only supported for PostgreSQL/,
    )
  } finally {
    harness.cleanup()
  }
})

test('sql_routine raw runs arbitrary SQL on any driver', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    const result = await harness.call('sql_routine', {
      instance: opened.id,
      op: 'raw',
      sql: 'create table raw_r (n integer); insert into raw_r values (2);',
      description: 'raw sql through sql_routine',
    })
    assert.equal(result.value.ok, true)
    const count = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select count(*) as n from raw_r',
      description: 'read raw routine table',
    })
    assert.equal(count.value.rows[0].n, 1)
  } finally {
    harness.cleanup()
  }
})
