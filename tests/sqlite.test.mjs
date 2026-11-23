import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { apply } from '../index.js'
import { splitStatements } from '../lib/sql.js'

/**
 * Build a plugin instance against a throwaway workspace and a fake context that
 * records the registered tools, so tool behavior can be exercised without DSH.
 */
function harness(t, options = {}) {
  const workspace = options.workspace ?? mkdtempSync(join(tmpdir(), 'dsh-sqlite-'))
  if (options.workspace === undefined) {
    // The sandbox can create files under its temp root but not delete them, so
    // cleanup is best effort; a failed removal must not fail the test.
    t.after(() => {
      try {
        rmSync(workspace, { recursive: true, force: true })
      } catch {
        /* sandboxed temp directories may be undeletable */
      }
    })
  }
  const registered = new Map()
  const disposers = []
  const extraRoots = options.additionalRoots ?? []
  const resources = options.resources === false
    ? undefined
    : {
        records: [],
        register(spec) {
          const handle = {
            id: `sqlite-${resources.records.length + 1}`,
            spec,
            released: false,
            release() {
              handle.released = true
              return 'released'
            },
            dispose(reason) {
              return spec.cancel?.(reason)
            },
            cancel(reason) {
              return spec.cancel?.(reason)
            },
          }
          resources.records.push(handle)
          return handle
        },
        cancel(id, reason) {
          const handle = resources.records.find((record) => record.id === id)
          if (handle === undefined) throw new Error(`unknown resource ${id}`)
          handle.spec.cancel?.(reason)
          return 'cancelled'
        },
      }
  const ctx = {
    tools: {
      register(definition) {
        if (registered.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`)
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
    },
    effect(fn) {
      const disposer = fn()
      disposers.push(disposer)
      return () => {}
    },
    get(name) {
      if (name === 'sandboxPolicy') {
        return { workspaceRoot: workspace, additionalWritableRoots: extraRoots }
      }
      if (name === 'backendResources') return resources
      return undefined
    },
  }
  apply(ctx, options.config ?? {})
  return {
    workspace,
    tools: registered,
    resources,
    call(name, args = {}, exec = {}) {
      const definition = registered.get(name)
      assert.ok(definition, `tool ${name} is registered`)
      // `description` is required now; tests that check the failure call the
      // wrapped definition directly instead of going through this helper.
      const withSummary =
        args.description === undefined ? { ...args, description: 'test call' } : args
      return definition.execute(withSummary, { signal: new AbortController().signal, ...exec })
    },
    dispose() {
      for (const disposer of disposers.reverse()) if (typeof disposer === 'function') disposer()
    },
  }
}

test('status lists the default database without creating it', async (t) => {
  const h = harness(t)
  const value = await h.call('sqlite_status')
  assert.equal(value.defaultDatabase, 'main')
  assert.equal(value.databases.length, 1)
  assert.equal(value.databases[0].name, 'main')
  assert.equal(value.databases[0].path, join('sqlite', 'agent.db'))
  assert.equal(value.databases[0].exists, false)
  assert.match(value.sqliteVersion, /^\d+\.\d+/)
  assert.equal(existsSync(join(h.workspace, 'sqlite')), false)
  assert.doesNotThrow(() => JSON.stringify(value))
})

test('exec creates a schema and query reads it back', async (t) => {
  const h = harness(t)
  const created = await h.call('sqlite_exec', {
    sql: `
      CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL);
      INSERT INTO user (name, score) VALUES ('alice', 9.5), ('bob', 7);
    `,
  })
  assert.equal(created.statements, 2)
  assert.equal(created.changes, 2)
  assert.equal(existsSync(join(h.workspace, 'sqlite', 'agent.db')), true)

  const inserted = await h.call('sqlite_exec', {
    sql: 'INSERT INTO user (name, score) VALUES (?, ?)',
    params: ['carol', 8],
  })
  assert.equal(inserted.changes, 1)
  assert.equal(inserted.lastInsertRowid, 3)

  const rows = await h.call('sqlite_query', { sql: 'SELECT id, name FROM user ORDER BY id' })
  assert.deepEqual(rows.columns, ['id', 'name'])
  assert.deepEqual(rows.rows, [
    { id: 1, name: 'alice' },
    { id: 2, name: 'bob' },
    { id: 3, name: 'carol' },
  ])
  assert.equal(rows.truncated, false)
})

test('query stops at the row budget and reports truncation', async (t) => {
  const h = harness(t, { config: { maxRows: 3 } })
  await h.call('sqlite_exec', { sql: 'CREATE TABLE n (i INTEGER);' })
  await h.call('sqlite_exec', {
    sql: 'INSERT INTO n (i) SELECT value FROM json_each(?)',
    params: [JSON.stringify([1, 2, 3, 4, 5, 6])],
  })
  const value = await h.call('sqlite_query', { sql: 'SELECT i FROM n ORDER BY i' })
  assert.equal(value.rowCount, 3)
  assert.equal(value.truncated, true)
  assert.deepEqual(value.rows, [{ i: 1 }, { i: 2 }, { i: 3 }])

  const narrowed = await h.call('sqlite_query', { sql: 'SELECT i FROM n ORDER BY i', maxRows: 2 })
  assert.equal(narrowed.rowCount, 2)
  await assert.rejects(h.call('sqlite_query', { sql: 'SELECT 1', maxRows: 0 }), /maxRows/)
})

test('query refuses multiple statements and non-row statements', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a INTEGER)' })
  await assert.rejects(h.call('sqlite_query', { sql: 'SELECT 1; SELECT 2' }), /single statement/)
  await assert.rejects(h.call('sqlite_query', { sql: 'INSERT INTO t (a) VALUES (1)' }), /sqlite_exec/)
  const count = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM t' })
  assert.deepEqual(count.rows, [{ n: 0 }])
})

test('database paths outside the workspace are rejected', async (t) => {
  const h = harness(t, { config: { databases: { main: '../escape.db' } } })
  await assert.rejects(h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' }), /outside the sandbox/)
  assert.equal(existsSync(resolve(h.workspace, '..', 'escape.db')), false)

  const absolute = harness(t, {
    config: { databases: { main: join(tmpdir(), 'outside-absolute.db') } },
  })
  // Status never throws: it reports the rejected path as an error field.
  const reported = await absolute.call('sqlite_status')
  assert.match(reported.databases[0].error, /outside the sandbox/)
  absolute.dispose()
})

test('absolute paths inside the workspace and :memory: still work', async (t) => {
  const h = harness(t)
  const inside = join(h.workspace, 'nested', 'abs.db')
  const configured = harness(t, {
    workspace: h.workspace,
    config: { databases: { main: inside } },
  })
  await configured.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' })
  assert.equal(existsSync(inside), true)
  configured.dispose()

  const memory = harness(t, { workspace: h.workspace, config: { databases: { main: ':memory:' } } })
  await memory.call('sqlite_exec', { sql: 'CREATE TABLE t (a); INSERT INTO t VALUES (1)' })
  const value = await memory.call('sqlite_query', { sql: 'SELECT * FROM t' })
  assert.deepEqual(value.rows, [{ a: 1 }])
  memory.dispose()
})

test('ATTACH, VACUUM INTO and writable_schema are denied', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a); INSERT INTO t VALUES (1)' })
  await assert.rejects(
    h.call('sqlite_query', { sql: "ATTACH DATABASE ':memory:' AS other" }),
    /ATTACH/,
  )
  await assert.rejects(
    h.call('sqlite_exec', { sql: `VACUUM INTO '${join(h.workspace, 'stolen.db')}'` }),
    /VACUUM INTO/,
  )
  assert.equal(existsSync(join(h.workspace, 'stolen.db')), false)
  await assert.rejects(h.call('sqlite_exec', { sql: 'PRAGMA writable_schema = 1' }), /writable_schema/)

  const stillThere = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM t' })
  assert.deepEqual(stillThere.rows, [{ n: 1 }])
})

test('a failing script rolls back its open transaction', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a INTEGER)' })
  await assert.rejects(
    h.call('sqlite_exec', {
      sql: 'BEGIN; INSERT INTO t VALUES (1); INSERT INTO missing VALUES (2); COMMIT;',
    }),
    /rolled back/,
  )
  const value = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM t' })
  assert.deepEqual(value.rows, [{ n: 0 }])
})

test('schema reports columns, indexes, foreign keys and triggers', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: `
      CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT);
      CREATE TABLE child (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL REFERENCES parent(id),
        note TEXT DEFAULT 'none'
      );
      CREATE INDEX child_parent ON child (parent_id);
      CREATE TRIGGER child_touch AFTER INSERT ON child BEGIN
        UPDATE child SET note = 'touched' WHERE id = new.id;
      END;
    `,
  })
  const value = await h.call('sqlite_schema')
  const child = value.objects.find((object) => object.name === 'child')
  assert.ok(child)
  assert.equal(value.truncated, false)
  assert.deepEqual(
    child.columns.map((column) => column.name),
    ['id', 'parent_id', 'note'],
  )
  assert.equal(child.columns[0].primaryKey, true)
  assert.equal(child.columns[2].defaultValue, "'none'")
  assert.deepEqual(child.foreignKeys, [{ from: 'parent_id', table: 'parent', to: 'id' }])
  assert.deepEqual(child.indexes.map((index) => index.name), ['child_parent'])
  assert.deepEqual(child.indexes[0].columns, ['parent_id'])
  assert.deepEqual(child.triggers, ['child_touch'])

  const only = await h.call('sqlite_schema', { table: 'par%' })
  assert.deepEqual(only.objects.map((object) => object.name), ['parent'])
  assert.doesNotThrow(() => JSON.stringify(value))
})

test('admin runs maintenance and writes a restorable backup', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a); INSERT INTO t VALUES (1), (2)' })
  const vacuum = await h.call('sqlite_admin', { op: 'vacuum' })
  assert.equal(vacuum.ok, true)

  const integrity = await h.call('sqlite_admin', { op: 'integrity_check' })
  assert.equal(integrity.ok, true)
  assert.deepEqual(integrity.details, [{ integrity_check: 'ok' }])

  const checkpoint = await h.call('sqlite_admin', { op: 'wal_checkpoint' })
  assert.equal(checkpoint.ok, true)

  const backupPath = join(h.workspace, 'backups', 'copy.db')
  const backup = await h.call('sqlite_admin', { op: 'backup', target: backupPath })
  assert.equal(backup.ok, true)
  assert.equal(backup.target, join('backups', 'copy.db'))
  assert.ok(backup.bytes > 0)
  assert.equal(existsSync(backupPath), true)

  const restored = harness(t, { workspace: h.workspace, config: { databases: { main: 'backups/copy.db' } } })
  const rows = await restored.call('sqlite_query', { sql: 'SELECT sum(a) AS total FROM t' })
  assert.deepEqual(rows.rows, [{ total: 3 }])
  restored.dispose()

  await assert.rejects(h.call('sqlite_admin', { op: 'backup' }), /target/)
  await assert.rejects(h.call('sqlite_admin', { op: 'shred' }), /Unknown op/)
})

test('read-only databases refuse writes', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' })
  h.dispose()

  const readOnly = harness(t, {
    workspace: h.workspace,
    config: { databases: { main: { path: 'sqlite/agent.db', readOnly: true } } },
  })
  await assert.rejects(readOnly.call('sqlite_exec', { sql: 'INSERT INTO t VALUES (1)' }), /read-only/)
  const rows = await readOnly.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM t' })
  assert.deepEqual(rows.rows, [{ n: 0 }])
  readOnly.dispose()
})

test('createIfMissing: false reports a missing file', async (t) => {
  const h = harness(t, { config: { createIfMissing: false } })
  await assert.rejects(h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' }), /createIfMissing/)
})

test('BLOBs and large integers stay JSON-safe', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE b (blob BLOB, big INTEGER); INSERT INTO b VALUES (x\'0102030405\', 9223372036854775807)',
  })
  const value = await h.call('sqlite_query', { sql: 'SELECT * FROM b' })
  const row = value.rows[0]
  assert.equal(row.blob.$bytes, 5)
  assert.equal(row.blob.$truncated, false)
  assert.equal(row.blob.$blob, Buffer.from([1, 2, 3, 4, 5]).toString('base64'))
  assert.equal(row.big, '9223372036854775807')
  assert.doesNotThrow(() => JSON.stringify(value))
})

test('relative database paths follow the calling session directory', async (t) => {
  const h = harness(t)
  const sessionDir = join(h.workspace, 'project')
  mkdirSync(sessionDir, { recursive: true })
  const agent = { session: { header: { cwd: sessionDir } } }
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' }, { agent })
  assert.equal(existsSync(join(sessionDir, 'sqlite', 'agent.db')), true)
  assert.equal(existsSync(join(h.workspace, 'sqlite', 'agent.db')), false)

  const status = await h.call('sqlite_status', {}, { agent })
  assert.equal(status.directory, sessionDir)
  assert.equal(status.databases[0].path, join('sqlite', 'agent.db'))
})

test('every tool renders its result without touching the arguments', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT)' })
  const calls = [
    ['sqlite_status', { description: 'render status' }],
    ['sqlite_exec', { sql: "INSERT INTO t (b) VALUES ('x')", description: 'render exec' }],
    ['sqlite_query', { sql: 'SELECT * FROM t', description: 'render query' }],
    ['sqlite_schema', { table: 't', description: 'render schema' }],
    ['sqlite_admin', { op: 'integrity_check', description: 'render admin' }],
    ['sqlite_lifespan_control', { op: 'open', path: ':memory:', description: 'render lifespan' }],
    ['sqlite_script', { op: 'dump', path: ':memory:', file: 'render-dump.sql', description: 'render script' }],
  ]
  for (const [name, args] of calls) {
    const definition = h.tools.get(name)
    const value = await definition.execute(args, { signal: new AbortController().signal })
    const blocks = definition.output.render(args, value)
    assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name} renders blocks`)
    assert.equal(blocks[0].type, 'text', `${name} renders text`)
    assert.match(blocks[0].text, /\S/, `${name} renders non-empty text`)
  }
})

test('an ad-hoc path opens a file without config entries', async (t) => {
  const h = harness(t)
  const created = await h.call('sqlite_exec', {
    sql: 'CREATE TABLE t (a); INSERT INTO t VALUES (1)',
    path: 'data/other.db',
  })
  assert.equal(created.changes, 1)
  assert.equal(existsSync(join(h.workspace, 'data', 'other.db')), true)

  const rows = await h.call('sqlite_query', { sql: 'SELECT a FROM t', path: 'data/other.db' })
  assert.deepEqual(rows.rows, [{ a: 1 }])
  assert.equal(rows.path, join('data', 'other.db'))

  const status = await h.call('sqlite_status', { path: 'data/other.db' })
  assert.equal(status.databases.length, 1)
  assert.equal(status.databases[0].tables, 1)

  await assert.rejects(
    h.call('sqlite_exec', { sql: 'CREATE TABLE x (a)', path: '../escape.db' }),
    /outside the sandbox/,
  )
})

test('VACUUM in caller SQL points at sqlite_admin', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)' })
  await assert.rejects(h.call('sqlite_exec', { sql: 'VACUUM' }), /sqlite_admin/)
  await assert.rejects(h.call('sqlite_exec', { sql: 'BEGIN; VACUUM; COMMIT;' }), /sqlite_admin/)
  const value = await h.call('sqlite_admin', { op: 'vacuum' })
  assert.equal(value.ok, true)
})

test('query binds positional and named parameters as data', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE u (id INTEGER PRIMARY KEY, name TEXT)' })
  await h.call('sqlite_exec', {
    sql: 'INSERT INTO u (name) VALUES (?), (?)',
    params: ['seed', 'x" OR 1=1 --'],
  })

  const positional = await h.call('sqlite_query', {
    sql: 'SELECT name FROM u WHERE id = ?',
    params: [2],
  })
  assert.deepEqual(positional.rows, [{ name: 'x" OR 1=1 --' }])

  const named = await h.call('sqlite_query', {
    sql: 'SELECT name AS n FROM u WHERE name = :name',
    params: { name: 'seed' },
  })
  assert.deepEqual(named.rows, [{ n: 'seed' }])

  // The injection-looking value is matched literally, not parsed as SQL.
  const literal = await h.call('sqlite_query', {
    sql: 'SELECT count(*) AS n FROM u WHERE name = ?',
    params: ['x" OR 1=1 --'],
  })
  assert.deepEqual(literal.rows, [{ n: 1 }])

  const returning = await h.call('sqlite_exec', {
    sql: 'INSERT INTO u (name) VALUES (?) RETURNING id',
    params: ['returned'],
  })
  assert.deepEqual(returning.rows, [{ id: 3 }])
  assert.equal(returning.changes, 1)
})

test('query is read-only and never creates the database file', async (t) => {
  const h = harness(t)
  await assert.rejects(h.call('sqlite_query', { sql: 'SELECT 1' }), /does not exist/)
  assert.equal(existsSync(join(h.workspace, 'sqlite')), false)

  await h.call('sqlite_exec', { sql: 'CREATE TABLE q (v TEXT)' })
  await assert.rejects(
    h.call('sqlite_query', { sql: "INSERT INTO q (v) VALUES ('x') RETURNING rowid" }),
    /read-only/,
  )
  const counted = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM q' })
  assert.deepEqual(counted.rows, [{ n: 0 }])

  await assert.rejects(
    h.call('sqlite_query', { sql: 'PRAGMA journal_mode = WAL' }),
    /read-only/,
  )
  const mode = await h.call('sqlite_query', { sql: 'PRAGMA journal_mode' })
  assert.equal(mode.rowCount, 1)
})

test('an unfinished transaction is rolled back and reported', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE tx (a INTEGER)' })

  const began = await h.call('sqlite_exec', { sql: 'BEGIN' })
  assert.equal(began.closedOpenTransaction, true)
  assert.equal(began.changes, 0)

  const leaked = await h.call('sqlite_exec', { sql: 'BEGIN; INSERT INTO tx VALUES (2)' })
  assert.equal(leaked.closedOpenTransaction, true)

  await h.call('sqlite_exec', { sql: 'INSERT INTO tx VALUES (1)' })
  const rows = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM tx' })
  assert.deepEqual(rows.rows, [{ n: 1 }])
})

test('a failing multi-statement script is atomic', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE atom (a INTEGER)' })
  await assert.rejects(
    h.call('sqlite_exec', {
      sql: 'INSERT INTO atom VALUES (1); INSERT INTO missing_table VALUES (2)',
    }),
    /no such table/,
  )
  const rows = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM atom' })
  assert.deepEqual(rows.rows, [{ n: 0 }])
})

test('backup refuses to overwrite an open database', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE b (a); INSERT INTO b VALUES (1)' })
  await assert.rejects(
    h.call('sqlite_admin', { op: 'backup', target: join(h.workspace, 'sqlite', 'agent.db') }),
    /currently open/,
  )
  const backup = await h.call('sqlite_admin', {
    op: 'backup',
    target: join(h.workspace, 'backups', 'ok.db'),
  })
  assert.equal(backup.ok, true)
  assert.ok(backup.bytes > 0)
})

test('an invalid backup target does not create the source', async (t) => {
  const h = harness(t)
  await assert.rejects(h.call('sqlite_admin', { op: 'backup' }), /target/)
  assert.equal(existsSync(join(h.workspace, 'sqlite')), false)
})

test('duplicate column names get distinct keys', async (t) => {
  const h = harness(t)
  const value = await h.call('sqlite_query', {
    sql: 'SELECT 1 AS a, 2 AS a, 3 AS A',
    path: ':memory:',
  })
  assert.deepEqual(value.columns, ['a', 'a_2', 'A'])
  assert.deepEqual(value.rows, [{ a: 1, a_2: 2, A: 3 }])
})

test('generated columns are listed', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE g (a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) VIRTUAL)',
  })
  const value = await h.call('sqlite_schema', { table: 'g' })
  const columns = value.objects[0].columns
  assert.deepEqual(columns.map((column) => column.name), ['a', 'b'])
  assert.equal(columns[1].generated, true)
})

test('database and path are mutually exclusive', async (t) => {
  const h = harness(t)
  await assert.rejects(
    h.call('sqlite_query', { sql: 'SELECT 1', database: 'main', path: ':memory:' }),
    /not both/,
  )
})

test('URI and alternate-data-stream paths are rejected', async (t) => {
  const h = harness(t)
  await assert.rejects(
    h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)', path: 'file:x.db' }),
    /Colons/,
  )
  await assert.rejects(
    h.call('sqlite_exec', { sql: 'CREATE TABLE t (a)', path: 'base.txt:hidden.db' }),
    /Colons/,
  )
  assert.equal(existsSync(join(h.workspace, 'file')), false)
})

test('an oversized first row is reported instead of silently dropped', async (t) => {
  const h = harness(t, { config: { maxBytes: 1024 } })
  await assert.rejects(
    h.call('sqlite_query', {
      sql: "SELECT printf('%.*c', 5000, 'x') AS big",
      path: ':memory:',
    }),
    /first row alone/i,
  )
})

test('PRAGMA foreign_keys cannot be toggled', async (t) => {
  const h = harness(t)
  await assert.rejects(
    h.call('sqlite_exec', { sql: 'PRAGMA foreign_keys = OFF' }),
    /fixed ON/,
  )
})

test('empty SQL is rejected before a file is created', async (t) => {
  const h = harness(t)
  await assert.rejects(h.call('sqlite_query', { sql: ';' }), /no statement/)
  await assert.rejects(h.call('sqlite_exec', { sql: '-- only a comment' }), /no statement/)
  assert.equal(existsSync(join(h.workspace, 'sqlite')), false)
})

test('DDL reports zero changes and no row id', async (t) => {
  const h = harness(t)
  const ddl = await h.call('sqlite_exec', { sql: 'CREATE TABLE dd (a INTEGER)' })
  assert.equal(ddl.changes, 0)
  assert.equal(ddl.lastInsertRowid, undefined)
  const insert = await h.call('sqlite_exec', { sql: 'INSERT INTO dd VALUES (1)' })
  assert.equal(insert.changes, 1)
  assert.equal(insert.lastInsertRowid, 1)
})

test(':memory: is isolated per session', async (t) => {
  const h = harness(t)
  const agentA = { session: { header: { id: 'sess-a', cwd: h.workspace } } }
  const agentB = { session: { header: { id: 'sess-b', cwd: h.workspace } } }
  await h.call(
    'sqlite_exec',
    { sql: 'CREATE TABLE m (a); INSERT INTO m VALUES (1)', path: ':memory:' },
    { agent: agentA },
  )
  await assert.rejects(
    h.call('sqlite_query', { sql: 'SELECT * FROM m', path: ':memory:' }, { agent: agentB }),
    /no such table/,
  )
  const rows = await h.call(
    'sqlite_query',
    { sql: 'SELECT count(*) AS n FROM m', path: ':memory:' },
    { agent: agentA },
  )
  assert.deepEqual(rows.rows, [{ n: 1 }])
})

test('opened connections are registered as backend resources', async (t) => {
  const h = harness(t)
  const agent = { session: { header: { id: 'sess-res', cwd: h.workspace } } }
  await h.call(
    'sqlite_exec',
    { sql: 'CREATE TABLE x (a)', path: ':memory:' },
    { agent },
  )
  assert.equal(h.resources.records.length, 1)
  const record = h.resources.records[0]
  assert.equal(record.spec.kind, 'sqlite')
  assert.equal(record.spec.sessionId, 'sess-res')
  assert.match(record.spec.label, /:memory:/)
  assert.match(record.spec.detail, /in-memory/)

  // Cancelling from the resource list closes the handle and drops the cache,
  // so the next call opens a fresh database.
  await record.spec.cancel('closed from the resource list')
  const rows = await h.call(
    'sqlite_query',
    { sql: 'SELECT count(*) AS n FROM sqlite_master', path: ':memory:' },
    { agent },
  )
  assert.deepEqual(rows.rows, [{ n: 0 }])
  assert.equal(h.resources.records.length, 2)
})

test('unloading releases tracked connections instead of cancelling them again', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', { sql: 'CREATE TABLE y (a)', path: ':memory:' })
  const record = h.resources.records[0]
  h.dispose()
  assert.equal(record.released, true)
})

test('a profile without backend-resource still works', async (t) => {
  const h = harness(t, { resources: false })
  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE z (a); INSERT INTO z VALUES (1)',
    path: ':memory:',
  })
  const rows = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM z', path: ':memory:' })
  assert.deepEqual(rows.rows, [{ n: 1 }])
})

test('lifespan control opens and closes a connection by id', async (t) => {
  const h = harness(t)
  const opened = await h.call('sqlite_lifespan_control', { op: 'open', path: ':memory:' })
  assert.equal(opened.ok, true)
  assert.match(opened.id, /^sqlite-\d+$/)
  assert.equal(opened.memory, true)
  assert.equal(opened.alreadyOpen, false)

  const again = await h.call('sqlite_lifespan_control', { op: 'open', path: ':memory:' })
  assert.equal(again.id, opened.id)
  assert.equal(again.alreadyOpen, true)

  await h.call('sqlite_exec', { sql: 'CREATE TABLE life (a)', path: ':memory:' })
  const status = await h.call('sqlite_status', { path: ':memory:' })
  assert.equal(status.databases[0].id, opened.id)
  assert.equal(status.databases[0].open, true)

  const closed = await h.call('sqlite_lifespan_control', { op: 'close', id: opened.id })
  assert.equal(closed.ok, true)
  assert.equal(closed.status, 'cancelled')
  assert.equal(closed.path, ':memory:')

  // A fresh connection: the table is gone.
  await assert.rejects(
    h.call('sqlite_query', { sql: 'SELECT * FROM life', path: ':memory:' }),
    /no such table/,
  )
  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'close', id: opened.id }),
    /No open database/,
  )
})

test('lifespan control works without backend-resource', async (t) => {
  const h = harness(t, { resources: false })
  const opened = await h.call('sqlite_lifespan_control', { op: 'open', path: ':memory:' })
  assert.equal(opened.id, 'sqlite-local-1')
  const closed = await h.call('sqlite_lifespan_control', { op: 'close', id: opened.id })
  assert.equal(closed.status, 'cancelled')
})

test('lifespan control validates its arguments', async (t) => {
  const h = harness(t)
  await assert.rejects(h.call('sqlite_lifespan_control', { op: 'open' }), /needs `path`/)
  await assert.rejects(h.call('sqlite_lifespan_control', { op: 'close' }), /needs `id`/)
  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'explode' }),
    /must be "open", "create" or "close"/,
  )
  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'open', path: '../escape.db' }),
    /outside the sandbox/,
  )
})

test('create makes a new database and open requires it to exist', async (t) => {
  const h = harness(t)
  const missing = join(h.workspace, 'data', 'fresh.db')

  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'open', path: missing }),
    /does not exist/,
  )
  assert.equal(existsSync(missing), false)

  const created = await h.call('sqlite_lifespan_control', { op: 'create', path: missing })
  assert.equal(created.ok, true)
  assert.match(created.id, /^sqlite-\d+$/)
  assert.equal(created.alreadyOpen, false)
  assert.equal(existsSync(missing), true)

  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'create', path: missing }),
    /already exists/,
  )

  const opened = await h.call('sqlite_lifespan_control', { op: 'open', path: missing })
  assert.equal(opened.id, created.id)
  assert.equal(opened.alreadyOpen, true)

  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE t (a); INSERT INTO t VALUES (1)',
    path: missing,
  })
  const rows = await h.call('sqlite_query', { sql: 'SELECT count(*) AS n FROM t', path: missing })
  assert.deepEqual(rows.rows, [{ n: 1 }])
})

test('create works when createIfMissing is false', async (t) => {
  const h = harness(t, { config: { createIfMissing: false } })
  const target = join(h.workspace, 'explicit.db')
  const created = await h.call('sqlite_lifespan_control', { op: 'create', path: target })
  assert.equal(created.ok, true)
  const rows = await h.call('sqlite_query', {
    sql: 'SELECT count(*) AS n FROM sqlite_master',
    path: target,
  })
  assert.deepEqual(rows.rows, [{ n: 0 }])
})

test('create respects the sandbox', async (t) => {
  const h = harness(t)
  await assert.rejects(
    h.call('sqlite_lifespan_control', { op: 'create', path: '../outside.db' }),
    /outside the sandbox/,
  )
})

test('every tool accepts a description and echoes it in the result', async (t) => {
  const h = harness(t)
  const names = [
    'sqlite_status',
    'sqlite_query',
    'sqlite_exec',
    'sqlite_schema',
    'sqlite_admin',
    'sqlite_script',
    'sqlite_lifespan_control',
  ]
  for (const name of names) {
    const definition = h.tools.get(name)
    assert.ok(definition.parameters.properties.description, `${name} declares description`)
    assert.equal(definition.parameters.properties.description.type, 'string')
  }

  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE r (a)',
    description: 'r.db - create the fixture table',
  })
  const definition = h.tools.get('sqlite_exec')
  const args = { sql: 'INSERT INTO r VALUES (1)', description: 'r.db - seed one row' }
  const value = await definition.execute(args, { signal: new AbortController().signal })
  const blocks = definition.output.render(args, value)
  assert.match(blocks[0].text, /reason: r\.db - seed one row/)

  // Missing summary stays missing, and the old `reason` name is ignored on purpose.
  const withoutSummary = definition.output.render({ sql: 'INSERT INTO r VALUES (2)' }, value)
  assert.doesNotMatch(withoutSummary[0].text, /reason:/)
  const legacy = definition.output.render(
    { sql: 'INSERT INTO r VALUES (3)', reason: 'legacy reason' },
    value,
  )
  assert.doesNotMatch(legacy[0].text, /reason:/)

  await assert.rejects(
    h.call('sqlite_query', { sql: 'SELECT 1', description: 42 }),
    /`description` must be a string/,
  )
  await assert.rejects(
    h.call('sqlite_query', { sql: 'SELECT 1', description: 'x'.repeat(501) }),
    /at most 500/,
  )
})

test('tools present a call card with the file and the summary', async (t) => {
  const h = harness(t)
  const status = h.tools.get('sqlite_status')
  const card = status.presentCall({ path: 'data/app.db', description: 'inspect the schema' })
  assert.equal(card.card, 'generic')
  assert.equal(card.kind, 'read')
  assert.equal(card.title, 'app.db · inspect the schema')

  assert.equal(status.presentCall({ path: 'data/app.db' }).title, 'app.db')
  assert.equal(status.presentCall({}).title, 'all databases')

  const lifespan = h.tools.get('sqlite_lifespan_control')
  assert.equal(
    lifespan.presentCall({ op: 'close', id: 'sqlite-7', description: 'free it' }).title,
    'sqlite-7 · free it',
  )
  assert.equal(
    lifespan.presentCall({ op: 'open', path: ':memory:' }).title,
    ':memory:',
  )

  const long = status.presentCall({ path: 'a.db', description: 'x'.repeat(120) })
  assert.ok(long.title.length <= 90, long.title)
  assert.match(long.title, /…$/)
})

test('every tool requires a description', async (t) => {
  const h = harness(t)
  const names = [
    'sqlite_status',
    'sqlite_query',
    'sqlite_exec',
    'sqlite_schema',
    'sqlite_admin',
    'sqlite_script',
    'sqlite_lifespan_control',
  ]
  for (const name of names) {
    const definition = h.tools.get(name)
    assert.ok(definition.parameters.required.includes('description'), `${name} declares it required`)
    await assert.rejects(
      definition.execute({}, { signal: new AbortController().signal }),
      /`description` is required/,
      `${name} rejects a missing description`,
    )
    await assert.rejects(
      definition.execute({ description: '   ' }, { signal: new AbortController().signal }),
      /`description` is required/,
      `${name} rejects a blank description`,
    )
  }
})

test('apply runs a schema file and rolls back a failing one', async (t) => {
  const h = harness(t)
  writeFileSync(
    join(h.workspace, 'schema.sql'),
    'CREATE TABLE a (x INTEGER);\nCREATE TABLE b (y TEXT);\n',
    'utf8',
  )
  const applied = await h.call('sqlite_script', {
    op: 'apply',
    file: 'schema.sql',
    path: ':memory:',
  })
  assert.equal(applied.statements, 2)
  assert.equal(applied.file, 'schema.sql')

  const tables = await h.call('sqlite_query', {
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    path: ':memory:',
  })
  assert.deepEqual(tables.rows, [{ name: 'a' }, { name: 'b' }])

  writeFileSync(
    join(h.workspace, 'broken.sql'),
    'CREATE TABLE c (x);\nINSERT INTO missing VALUES (1);\n',
    'utf8',
  )
  await assert.rejects(
    h.call('sqlite_script', { op: 'apply', file: 'broken.sql', path: ':memory:' }),
    /no such table/,
  )
  const after = await h.call('sqlite_query', {
    sql: "SELECT count(*) AS n FROM sqlite_master WHERE name = 'c'",
    path: ':memory:',
  })
  assert.deepEqual(after.rows, [{ n: 0 }])
})

test('dump writes SQL that can be applied to another database', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: "CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO p (name) VALUES ('a'), ('b')",
    path: 'src.db',
  })
  const dumped = await h.call('sqlite_script', {
    op: 'dump',
    path: 'src.db',
    file: 'dump.sql',
    include: 'all',
  })
  assert.ok(dumped.bytes > 0)
  assert.equal(dumped.rows, 2)
  assert.equal(dumped.tables, 1)

  const applied = await h.call('sqlite_script', { op: 'apply', path: 'copy.db', file: 'dump.sql' })
  assert.ok(applied.statements >= 2)
  const rows = await h.call('sqlite_query', { sql: 'SELECT name FROM p ORDER BY id', path: 'copy.db' })
  assert.deepEqual(rows.rows, [{ name: 'a' }, { name: 'b' }])

  const schemaOnly = await h.call('sqlite_script', {
    op: 'dump',
    path: 'src.db',
    file: 'schema-only.sql',
    include: 'schema',
  })
  assert.equal(schemaOnly.rows, 0)
})

test('export writes CSV and JSON files', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: "CREATE TABLE e (id INTEGER, name TEXT); INSERT INTO e VALUES (1, 'x,y'), (2, NULL)",
    path: ':memory:',
  })
  const csv = await h.call('sqlite_script', {
    op: 'export',
    path: ':memory:',
    file: 'out.csv',
    sql: 'SELECT id, name FROM e ORDER BY id',
  })
  assert.equal(csv.rows, 2)
  assert.equal(csv.format, 'csv')
  assert.equal(readFileSync(join(h.workspace, 'out.csv'), 'utf8'), 'id,name\n1,"x,y"\n2,\n')

  const json = await h.call('sqlite_script', {
    op: 'export',
    path: ':memory:',
    file: 'out.json',
    sql: 'SELECT id, name FROM e ORDER BY id',
  })
  assert.equal(json.format, 'json')
  assert.deepEqual(JSON.parse(readFileSync(join(h.workspace, 'out.json'), 'utf8')), [
    { id: 1, name: 'x,y' },
    { id: 2, name: null },
  ])
})

test('import inserts JSON rows in one transaction', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql: 'CREATE TABLE i (id INTEGER, name TEXT, extra TEXT)',
    path: ':memory:',
  })
  writeFileSync(
    join(h.workspace, 'rows.json'),
    JSON.stringify([{ id: 1, name: 'a' }, { id: 2, name: 'b', extra: 'x' }]),
    'utf8',
  )
  const imported = await h.call('sqlite_script', {
    op: 'import',
    path: ':memory:',
    file: 'rows.json',
    table: 'i',
  })
  assert.equal(imported.rows, 2)
  const rows = await h.call('sqlite_query', {
    sql: 'SELECT id, name, extra FROM i ORDER BY id',
    path: ':memory:',
  })
  assert.deepEqual(rows.rows, [
    { id: 1, name: 'a', extra: null },
    { id: 2, name: 'b', extra: 'x' },
  ])

  writeFileSync(join(h.workspace, 'bad.json'), '{"not":"an array"}', 'utf8')
  await assert.rejects(
    h.call('sqlite_script', { op: 'import', path: ':memory:', file: 'bad.json', table: 'i' }),
    /JSON array/,
  )
  await assert.rejects(
    h.call('sqlite_script', { op: 'import', path: ':memory:', file: 'rows.json', table: 'missing' }),
    /does not exist/,
  )
})

test('script files respect the sandbox and the SQL rules', async (t) => {
  const h = harness(t)
  await assert.rejects(
    h.call('sqlite_script', { op: 'apply', file: '../outside.sql', path: ':memory:' }),
    /outside the sandbox/,
  )
  await assert.rejects(
    h.call('sqlite_script', { op: 'apply', file: 'missing.sql', path: ':memory:' }),
    /does not exist/,
  )
  writeFileSync(join(h.workspace, 'forbidden.sql'), 'PRAGMA foreign_keys = OFF;', 'utf8')
  await assert.rejects(
    h.call('sqlite_script', { op: 'apply', file: 'forbidden.sql', path: ':memory:' }),
    /fixed ON/,
  )
  await assert.rejects(h.call('sqlite_script', { op: 'explode', file: 'x.sql' }), /must be "apply"/)
})

test('admin foreign_key_check reports a clean database', async (t) => {
  const h = harness(t)
  await h.call('sqlite_exec', {
    sql:
      'CREATE TABLE parent (id INTEGER PRIMARY KEY); ' +
      'CREATE TABLE child (pid INTEGER REFERENCES parent(id)); ' +
      'INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1)',
    path: ':memory:',
  })
  const check = await h.call('sqlite_admin', { op: 'foreign_key_check', path: ':memory:' })
  assert.equal(check.ok, true)
  assert.deepEqual(check.details, [])
})

test('disposing the plugin removes every tool', async (t) => {
  const h = harness(t)
  assert.equal(h.tools.size, 7)
  h.dispose()
  assert.equal(h.tools.size, 0)
})

test('splitStatements ignores terminators in strings and comments', () => {
  assert.deepEqual(splitStatements('SELECT 1; SELECT 2'), ['SELECT 1', 'SELECT 2'])
  assert.deepEqual(splitStatements("SELECT ';' AS semi"), ["SELECT ';' AS semi"])
  assert.deepEqual(splitStatements('SELECT "a;b" -- ; comment\nFROM t'), ['SELECT "a;b" -- ; comment\nFROM t'])
  assert.deepEqual(splitStatements('SELECT 1 /* ; */ ; '), ['SELECT 1 /* ; */'])
  assert.deepEqual(splitStatements("INSERT INTO t VALUES ('it''s; fine')"), [
    "INSERT INTO t VALUES ('it''s; fine')",
  ])
  assert.deepEqual(splitStatements('   '), [])
})
