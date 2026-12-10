import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createAccessStore, defaultPasswordKey, resolvePassword } from '../lib/access.js'
import { normalizeConfig } from '../lib/config.js'
import { connect as connectMysql } from '../lib/drivers/mysql.js'
import { connect as connectPostgresql } from '../lib/drivers/postgresql.js'
import { csvField, quoteIdent, splitStatements, toPostgresPlaceholders } from '../lib/sql.js'

test('toPostgresPlaceholders renumbers only real placeholders', () => {
  assert.equal(
    toPostgresPlaceholders("select * from t where a = ? and b = '?' and c = ? -- ? in comment\n"),
    "select * from t where a = $1 and b = '?' and c = $2 -- ? in comment\n".replaceAll('$', String.fromCharCode(36)),
  )
})

test('quoteIdent follows each dialect', () => {
  const BT = String.fromCharCode(96)
  assert.equal(quoteIdent('a"b'), '"a""b"')
  assert.equal(quoteIdent('a' + BT + 'b', 'mysql'), BT + 'a' + BT + BT + 'b' + BT)
})

test('splitStatements handles quotes, comments and trigger bodies', () => {
  assert.deepEqual(splitStatements("select ';'; select 2"), ["select ';'", 'select 2'])
  const trigger = 'create trigger t after insert on x begin update x set a = 1; update x set b = 2; end;'
  assert.equal(splitStatements(trigger).length, 1)
  assert.equal(splitStatements('-- ;\nselect 1').length, 1)
})

test('csvField quotes separators, quotes and newlines', () => {
  assert.equal(csvField('plain'), 'plain')
  assert.equal(csvField('a,b'), '"a,b"')
  assert.equal(csvField('a"b'), '"a""b"')
  assert.equal(csvField('a\nb'), '"a\nb"')
})

test('defaultPasswordKey is stable and readable', () => {
  assert.equal(defaultPasswordKey('mysql', 'mysql://db.example.com:3306'), 'SQL_MYSQL_DB_EXAMPLE_COM_PASSWORD')
  assert.equal(defaultPasswordKey('postgresql', 'postgresql://[::1]:5432'), 'SQL_POSTGRESQL_1_PASSWORD')
})

test('resolvePassword prefers a stored credential and falls back to the environment', async () => {
  const ctx = {
    get(key) {
      if (key !== 'credentials') return undefined
      return { resolve: async (name) => (name === 'STORED' ? { value: 'secret' } : undefined) }
    },
  }
  const stored = await resolvePassword(ctx, { driver: 'mysql', baseUrl: 'mysql://host:3306', passwordKey: 'STORED' })
  assert.deepEqual(stored, { value: 'secret', key: 'STORED' })
  process.env.SQL_TEST_PASSWORD = 'from-env'
  try {
    const env = await resolvePassword({ get: () => undefined }, { driver: 'mysql', baseUrl: 'mysql://host:3306', passwordKey: 'SQL_TEST_PASSWORD' })
    assert.equal(env.value, 'from-env')
  } finally {
    delete process.env.SQL_TEST_PASSWORD
  }
  await assert.rejects(
    resolvePassword({ get: () => undefined }, { driver: 'mysql', baseUrl: 'mysql://host:3306', passwordKey: 'SQL_MISSING_PASSWORD' }),
    /No password for mysql/,
  )
})

test('access store persists, lists and forgets entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sql-access-'))
  try {
    const file = join(root, 'access.json')
    const store = createAccessStore(file)
    assert.equal(store.list().length, 0)
    store.remember({ hash: 'abc', driver: 'sqlite', target: 'x.db' })
    assert.equal(store.has('abc'), true)
    const again = createAccessStore(file)
    assert.equal(again.get('abc').driver, 'sqlite')
    assert.equal(again.forget('abc'), true)
    assert.equal(again.forget('abc'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a malformed access file is treated as empty', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sql-access-'))
  try {
    const file = join(root, 'access.json')
    writeFileSync(file, '{not json', 'utf8')
    const store = createAccessStore(file)
    assert.equal(store.list().length, 0)
    store.remember({ hash: 'x', driver: 'sqlite' })
    assert.equal(store.has('x'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('MySQL and PostgreSQL connection failures are reported, not swallowed', async () => {
  const config = normalizeConfig({ connectTimeoutMs: 1500 })
  await assert.rejects(
    connectMysql({ config, baseUrl: 'mysql://127.0.0.1:1', username: 'u', password: 'p' }),
  )
  await assert.rejects(
    connectPostgresql({ config, baseUrl: 'postgresql://127.0.0.1:1', username: 'u', password: 'p', database: 'd' }),
  )
})
