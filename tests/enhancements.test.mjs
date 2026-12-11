/**
 * Tests for the four SQL tool enhancements: CSV import, sql_query EXPLAIN,
 * schema patterns in the MySQL/PostgreSQL drivers, and MySQL schema dumps.
 *
 * Driver helpers are pure (they take a statement runner), so the MySQL and
 * PostgreSQL paths are exercised without a live server.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { normalizeConfig } from '../lib/config.js'
import {
  MYSQL_CAPABILITIES,
  dumpMysqlSchema,
  mysqlTableListQuery,
  tableNameFilter as mysqlTableNameFilter,
} from '../lib/drivers/mysql.js'
import {
  dumpPostgresSchema,
  postgresTableListQuery,
  tableDdlForPostgres,
  tableNameFilter as postgresTableNameFilter,
} from '../lib/drivers/postgresql.js'
import { createScope } from '../lib/paths.js'
import { explainStatement, parseCsv, registerTools } from '../lib/tools.js'
import { createHarness } from './helpers.mjs'

/**
 * Register the real tool definitions against a fake manager that returns one
 * pre-built connection, so driver behavior can be observed without a network.
 */
function createFakeToolbox({ driver, conn, root }) {
  const config = normalizeConfig({})
  const definitions = new Map()
  const ctx = {
    effect: (fn) => fn(),
    get: () => undefined,
    tools: {
      register(definition) {
        definitions.set(definition.name, definition)
        return { dispose() {} }
      },
    },
  }
  const entry = { id: 'sql-fake-1', driver, target: 'fake://' + driver, conn }
  const manager = {
    get(id) {
      if (String(id) !== entry.id) throw new Error('No open instance with id "' + String(id) + '".')
      return entry
    },
  }
  const scopeFor = async () => createScope({ baseDir: root })
  const access = {
    file: join(root, 'access.json'),
    list: () => [],
    has: () => false,
    remember() {},
    forget: () => false,
  }
  registerTools(ctx, { config, manager, scopeFor, access })
  const exec = { agent: { session: { header: { cwd: root, id: 'session-fake' } } } }
  return {
    async call(name, args) {
      const definition = definitions.get(name)
      if (definition === undefined) throw new Error('No such tool: ' + name)
      const value = await definition.execute(args, exec)
      return { value, blocks: definition.output.render(args, value) }
    },
  }
}

// --- 1. CSV parser ---------------------------------------------------------

test('parseCsv handles quotes, doubled quotes, embedded newlines and empty fields', () => {
  const rows = parseCsv('id,name,note\r\n1,Ada,"hello, world"\r\n2,"Bo ""B""",\r\n3,"multi\nline",x\r\n')
  assert.deepEqual(rows, [
    { id: '1', name: 'Ada', note: 'hello, world' },
    { id: '2', name: 'Bo "B"', note: null },
    { id: '3', name: 'multi\nline', note: 'x' },
  ])
  // A header-only document yields no rows; a trailing record separator adds none.
  assert.deepEqual(parseCsv('a,b\n'), [])
  // Quoted empty fields are null too, and plain values stay strings.
  assert.deepEqual(parseCsv('"a","b"\r\n"",null\r\n'), [{ a: null, b: 'null' }])
  // Blank lines are skipped instead of becoming a one-field mismatch.
  assert.deepEqual(parseCsv('name,score\nAda,1\n\nBo,2'), [
    { name: 'Ada', score: '1' },
    { name: 'Bo', score: '2' },
  ])
})

test('parseCsv rejects header mismatches and malformed documents', () => {
  assert.throws(() => parseCsv('a,b\n1,2,3\n'), /CSV row 1 has 3 fields but the header has 2/)
  assert.throws(() => parseCsv('a,b\n1,2\n1\n'), /CSV row 2 has 1 fields but the header has 2/)
  assert.throws(() => parseCsv('a,a\n1,2\n'), /repeats column "a"/)
  assert.throws(() => parseCsv('a,\n1,2\n'), /empty column name/)
  assert.throws(() => parseCsv('a,b\n"open'), /unterminated/)
  assert.throws(() => parseCsv(''), /header row/)
})

// --- 1b. CSV import end-to-end --------------------------------------------

test('sql_script imports a CSV file into SQLite and the database casts values', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table people (id integer primary key, name text, note text);',
      description: 'create CSV import target',
    })
    const csv = 'id,name,note\r\n1,Ada,"hello, world"\r\n2,"Bo ""B""",\r\n3,"multi\nline",plain\r\n'
    writeFileSync(join(harness.root, 'people.csv'), csv, 'utf8')
    const imported = await harness.call('sql_script', {
      instance: opened.id,
      op: 'import',
      file: 'people.csv',
      table: 'people',
      description: 'import csv rows',
    })
    assert.equal(imported.value.format, 'csv')
    assert.equal(imported.value.rows, 3)
    const read = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select id, name, note from people order by id',
      description: 'read imported rows',
    })
    assert.deepEqual(read.value.rows, [
      { id: 1, name: 'Ada', note: 'hello, world' },
      { id: 2, name: 'Bo "B"', note: null },
      { id: 3, name: 'multi\nline', note: 'plain' },
    ])
  } finally {
    harness.cleanup()
  }
})

test('sql_script import honors an explicit format and the maxFileRows cap', async () => {
  const harness = createHarness({ config: { maxFileRows: 2 } })
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table t (a text, b text);',
      description: 'create import target',
    })
    // .txt would be inferred as JSON; the explicit format wins.
    writeFileSync(join(harness.root, 'rows.txt'), 'a,b\n1,2\n3,4\n', 'utf8')
    const imported = await harness.call('sql_script', {
      instance: opened.id,
      op: 'import',
      file: 'rows.txt',
      table: 't',
      format: 'csv',
      description: 'import csv with explicit format',
    })
    assert.equal(imported.value.format, 'csv')
    assert.equal(imported.value.rows, 2)
    writeFileSync(join(harness.root, 'too-many.csv'), 'a,b\n1,2\n3,4\n5,6\n', 'utf8')
    await assert.rejects(
      harness.call('sql_script', {
        instance: opened.id,
        op: 'import',
        file: 'too-many.csv',
        table: 't',
        description: 'import over the cap',
      }),
      /over the 2-row cap/,
    )
  } finally {
    harness.cleanup()
  }
})

// --- 2. sql_query EXPLAIN --------------------------------------------------

test('explainStatement wraps each dialect around the inner statement', () => {
  assert.equal(explainStatement('select 1', 'sqlite'), 'EXPLAIN QUERY PLAN select 1')
  assert.equal(explainStatement(' select 1 ', 'mysql'), 'EXPLAIN select 1')
  assert.equal(explainStatement('select 1', 'postgresql'), 'EXPLAIN (FORMAT JSON) select 1')
  assert.throws(() => explainStatement('select 1', 'oracle'), /not supported/)
  assert.throws(() => explainStatement('   ', 'sqlite'), /empty/)
})

test('sql_query explain returns a SQLite plan without running the statement', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table t (n integer); insert into t values (1), (2);',
      description: 'seed explain fixture',
    })
    const plan = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select n from t where n = 1',
      explain: true,
      description: 'sqlite query plan',
    })
    assert.equal(plan.value.truncated, false)
    assert.equal(plan.value.rowCount > 0, true)
    assert.equal(plan.value.columns.includes('detail'), true)
    assert.equal(plan.value.rows.every((row) => typeof row.detail === 'string'), true)
    // EXPLAIN wraps the statement, so even a DELETE returns a plan and does not run.
    const writePlan = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'delete from t',
      explain: true,
      description: 'explain write',
    })
    assert.equal(writePlan.value.statements, 1)
    const remaining = await harness.call('sql_query', {
      instance: opened.id,
      sql: 'select count(*) as n from t',
      description: 'rows survived the explained delete',
    })
    assert.equal(remaining.value.rows[0].n, 2)
  } finally {
    harness.cleanup()
  }
})

// --- 3. Schema patterns ----------------------------------------------------

test('MySQL and PostgreSQL schema patterns become LIKE only for wildcards', () => {
  assert.deepEqual(mysqlTableNameFilter('users'), { pattern: 'users', like: false })
  assert.deepEqual(mysqlTableNameFilter('app_*'), { pattern: 'app_%', like: true })
  assert.deepEqual(mysqlTableNameFilter('user_'), { pattern: 'user_', like: true })
  assert.deepEqual(mysqlTableNameFilter(''), { pattern: undefined, like: false })
  assert.deepEqual(mysqlTableNameFilter(undefined), { pattern: undefined, like: false })
  assert.deepEqual(postgresTableNameFilter('app*'), { pattern: 'app%', like: true })
  assert.deepEqual(postgresTableNameFilter('users'), { pattern: 'users', like: false })
})

test('schema table list queries filter before per-table metadata', () => {
  const exact = mysqlTableListQuery('users')
  assert.deepEqual(exact.params, ['users'])
  assert.match(exact.sql, /table_name = \?/)
  assert.equal(/table_name like/i.test(exact.sql), false)
  assert.match(exact.sql, /order by table_name$/)

  const like = mysqlTableListQuery('app_*')
  assert.match(like.sql, /table_name like \?/)
  assert.deepEqual(like.params, ['app_%'])

  const all = mysqlTableListQuery(undefined)
  assert.deepEqual(all.params, [])
  assert.equal(/table_name (like|=)/.test(all.sql), false)

  const pgExact = postgresTableListQuery('users')
  assert.match(pgExact.sql, /table_name = \$1/)
  assert.deepEqual(pgExact.params, ['users'])

  const pgLike = postgresTableListQuery('app*')
  assert.match(pgLike.sql, /table_name like \$1/)
  assert.deepEqual(pgLike.params, ['app%'])
  assert.deepEqual(postgresTableListQuery(undefined).params, [])
})

test('sql_schema keeps SQLite pattern matching unchanged', async () => {
  const harness = createHarness()
  try {
    const opened = await harness.open()
    await harness.call('sql_exec', {
      instance: opened.id,
      sql: 'create table parent (id integer); create table child (id integer); create table other (id integer);',
      description: 'schema pattern fixture',
    })
    const names = async (table) => {
      const result = await harness.call('sql_schema', {
        instance: opened.id,
        table,
        description: 'read schema of ' + String(table),
      })
      return result.value.objects.map((object) => object.name)
    }
    assert.deepEqual(await names('child'), ['child'])
    assert.deepEqual(await names('chi%'), ['child'])
    assert.deepEqual(await names('ch_ld'), ['child'])
    assert.deepEqual(await names('par*'), ['parent'])
    assert.deepEqual(await names(undefined), ['child', 'other', 'parent'])
  } finally {
    harness.cleanup()
  }
})

// --- 4. MySQL schema dump --------------------------------------------------

test('dumpMysqlSchema joins SHOW CREATE TABLE output with semicolons', async () => {
  const statements = []
  const run = async (sql) => {
    statements.push(sql)
    if (sql.startsWith('select table_name')) {
      return { columns: ['name'], rows: [{ name: 'beta' }, { name: 'alpha' }] }
    }
    const match = /SHOW CREATE TABLE `([^`]+)`/.exec(sql)
    assert.notEqual(match, null, 'unexpected statement: ' + sql)
    const table = match[1]
    return {
      columns: ['Table', 'Create Table'],
      rows: [{ Table: table, 'Create Table': 'CREATE TABLE `' + table + '` (`id` int)' }],
    }
  }
  const dump = await dumpMysqlSchema(run)
  assert.equal(dump.tables, 2)
  assert.equal(dump.rows, 0)
  assert.equal(dump.text, 'CREATE TABLE `beta` (`id` int);\nCREATE TABLE `alpha` (`id` int);\n')
  assert.equal(dump.bytes, Buffer.byteLength(dump.text))
  assert.equal(statements.filter((sql) => sql.startsWith('SHOW CREATE TABLE')).length, 2)
})

test('dumpMysqlSchema falls back to the second column and handles empty databases', async () => {
  const run = async (sql) =>
    sql.startsWith('select table_name')
      ? { rows: [{ name: 't' }] }
      : { rows: [{ Table: 't', Definition: 'CREATE TABLE `t` (`id` int)' }] }
  assert.equal((await dumpMysqlSchema(run)).text, 'CREATE TABLE `t` (`id` int);\n')
  assert.deepEqual(await dumpMysqlSchema(async () => ({ rows: [] })), { text: '', bytes: 0, tables: 0, rows: 0 })
})

test('sql_script dump on MySQL writes schema and rejects data dumps', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sql-enh-'))
  try {
    assert.equal(MYSQL_CAPABILITIES.dump, true)
    const includes = []
    const toolbox = createFakeToolbox({
      driver: 'mysql',
      root,
      conn: {
        capabilities: MYSQL_CAPABILITIES,
        async dump(include) {
          includes.push(include)
          const text = 'CREATE TABLE `t` (`id` int NOT NULL);\n'
          return { text, bytes: Buffer.byteLength(text), tables: 1, rows: 0 }
        },
      },
    })
    const schema = await toolbox.call('sql_script', {
      instance: 'sql-fake-1',
      op: 'dump',
      file: 'dump.sql',
      include: 'schema',
      description: 'mysql schema dump',
    })
    assert.equal(schema.value.ok, true)
    assert.equal(schema.value.include, 'schema')
    assert.deepEqual(includes, ['schema'])
    assert.match(readFileSync(join(root, 'dump.sql'), 'utf8'), /CREATE TABLE `t`/)
    await assert.rejects(
      toolbox.call('sql_script', {
        instance: 'sql-fake-1',
        op: 'dump',
        file: 'data.sql',
        include: 'all',
        description: 'mysql data dump',
      }),
      /data dump is only supported for SQLite/,
    )
    assert.deepEqual(includes, ['schema'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PostgreSQL dump stays unsupported', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sql-enh-'))
  try {
    const toolbox = createFakeToolbox({
      driver: 'postgresql',
      root,
      conn: {
        capabilities: { dump: false },
        async dump() {
          throw new Error('PostgreSQL dump must never be called.')
        },
      },
    })
    await assert.rejects(
      toolbox.call('sql_script', {
        instance: 'sql-fake-1',
        op: 'dump',
        file: 'pg.sql',
        include: 'schema',
        description: 'postgres dump',
      }),
      /SQL dump is only supported for SQLite instances/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('PostgreSQL schema dump renders identity, defaults and the primary key', () => {
  const ddl = tableDdlForPostgres(
    'items',
    [
      { name: 'id', type: 'integer', notNull: true, identity: 'd', defaultExpr: null },
      { name: 'name', type: 'text', notNull: false, identity: '', defaultExpr: null },
      { name: 'qty', type: 'integer', notNull: false, identity: '', defaultExpr: '0' },
    ],
    ['id'],
  )
  assert.equal(
    ddl,
    'CREATE TABLE "items" ("id" integer GENERATED BY DEFAULT AS IDENTITY NOT NULL, ' +
      '"name" text, "qty" integer DEFAULT 0, PRIMARY KEY ("id"))',
  )
})

test('dumpPostgresSchema walks tables and their columns', async () => {
  const calls = []
  const runner = async (sql) => {
    calls.push(sql)
    if (sql.includes('information_schema.tables')) return { rows: [{ name: 'items' }] }
    if (sql.includes('pg_attribute') && sql.includes('format_type')) {
      return { rows: [{ name: 'id', type: 'integer', not_null: true, identity: 'd', default_expr: null }] }
    }
    if (sql.includes('indisprimary')) return { rows: [{ name: 'id' }] }
    return { rows: [] }
  }
  const dump = await dumpPostgresSchema(runner)
  assert.match(dump.text, /CREATE TABLE "items" \("id" integer GENERATED BY DEFAULT AS IDENTITY NOT NULL, PRIMARY KEY \("id"\)\);/)
  assert.equal(dump.tables, 1)
  assert.equal(calls.length, 3)
})
