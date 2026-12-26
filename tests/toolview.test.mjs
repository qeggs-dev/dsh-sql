/**
 * Client-half ToolView contract tests.
 *
 * client.js is evaluated in a VM with a fake module registrar, so no Harness,
 * browser, profile or network is involved. The tests cover the keyed slot
 * registration, the pure summary/model derivation, both real block shapes, the
 * formatted output and the rendered tree with the official primitives stubbed.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../client.js', import.meta.url)

/** Tiny React stub: hooks are only needed when the component is invoked. */
function makeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useRef(initial) {
      return { current: initial }
    },
    Component: class {
      constructor(props) {
        this.props = props
      }
    }
  }
}

/** Official-primitives stub: a plain disclosure row, inspect button and icons. */
function makePrimitives(React) {
  const h = React.createElement
  const DisclosureRow = function DisclosureRow(props) {
    return h(
      'div',
      { 'data-disclosure-row': 'true', 'data-open': String(props.open), 'data-expandable': String(props.expandable) },
      h('span', { 'data-icon-slot': 'true' }, props.icon),
      h('span', { 'data-row-title': 'true' }, props.title),
      props.collapsedContent,
      props.children
    )
  }
  const InspectButton = function InspectButton(props) {
    return h('button', { 'data-inspect-button': 'true', onClick: props.onClick }, props.label)
  }
  const Icon = function Icon(props) {
    return h('svg', { 'data-stub-icon': 'true', width: props.size, height: props.size })
  }
  return {
    DisclosureRow,
    InspectButton,
    IconDataOutlineRegular: Icon,
    IconShieldOutlineRegular: Icon,
    IconGaugeOutlineRegular: Icon,
    IconSearchOutlineRegular: Icon,
    IconPlayOutlineRegular: Icon,
    IconSlidersTwoOutlineRegular: Icon,
    IconDownloadOutlineRegular: Icon,
    IconAlarmClockOutlineRegular: Icon,
    IconClockOutlineRegular: Icon,
    IconBranchOutlineRegular: Icon,
    IconFlatListOutlineRegular: Icon,
    IconSkillOutlineRegular: Icon
  }
}

/** Evaluate client.js in a sandbox and materialize its plugin object. */
async function loadClientPlugin({ primitives, rootEmpty = false, clientSubpath = true } = {}) {
  const source = await readFile(CLIENT_PATH, 'utf8')
  let registration
  const window = { __ModuleLoader__: { load(value) { registration = value } } }
  vm.runInNewContext(source, { window, console, document: undefined, navigator: undefined }, { filename: 'client.js' })
  assert.equal(registration.id, '@qeggs-dev/dsh-sql')
  const React = makeReact()
  const stubPrimitives = primitives === true ? makePrimitives(React) : undefined
  const requested = []
  const plugin = registration.factory((id) => {
    requested.push(id)
    if (id === 'react') return React
    if (stubPrimitives !== undefined) {
      if (id === '@deepseek-ai/dsh-client-ui-primitives/client') {
        if (clientSubpath) return stubPrimitives
        throw new Error('no ./client export in this host')
      }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') {
        // DSH 0.4: the bare root is the Host entry, which exports only apply().
        return rootEmpty ? { apply() {} } : stubPrimitives
      }
    }
    throw new Error('unexpected require: ' + id)
  })
  if (plugin.__sqlToolviewTest) window.__DSH_SQL_TOOLVIEW_TEST__ = plugin.__sqlToolviewTest
  return { plugin, window, React, requested }
}

/** Fake PartialArguments carrying the fields a call passes. */
function argsOf(fields = {}) {
  return {
    text(key) { return typeof fields[key] === 'string' ? fields[key] : undefined },
    value(key) { return fields[key] },
    keys() { return Object.keys(fields) },
    closed() { return true }
  }
}

function startBlock(name, fields = {}) {
  return { name, phase: 'start', args: argsOf(fields), argsRaw: JSON.stringify(fields) }
}

/** A settled ToolResultNode: kind='tool-result', no phase field. */
function resultBlock(name, fields = {}, output = '{"ok":true}', extra = {}) {
  const text = typeof output === 'string' ? output : JSON.stringify(output)
  return {
    kind: 'tool-result',
    name,
    args: argsOf(fields),
    call: { name, argsRaw: JSON.stringify(fields) },
    content: text === null ? [] : [{ type: 'text', text }],
    isError: false,
    meta: undefined,
    error: undefined,
    ...extra
  }
}

/** Run apply against a recording slot table. */
function applyWithRecordedSlots(plugin, ctxPatch = {}) {
  const registrations = []
  const localeCalls = []
  const ctx = {
    get(name) {
      if (name === 'locale') {
        return {
          register(namespace, id, dict) { localeCalls.push({ namespace, id, dict }) },
          bind(namespace) { return (key, params) => pluginDict(namespace, key, params) }
        }
      }
      return undefined
    },
    effect(callback) { return callback() },
    slots: {
      inject(_name, callback) {
        const value = callback()
        if (value && typeof value.next === 'function') {
          let step = value.next()
          while (!step.done) step = value.next()
        }
        return value
      },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      }
    },
    ...ctxPatch
  }
  const dicts = new Map()
  function pluginDict(namespace, key, params) {
    const dict = dicts.get(namespace) || {}
    const value = dict[key] ?? key
    if (params === undefined || params === null) return value
    return value.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
  }
  // The real locale service is registered through ctx.effect; capture the
  // calls so the fake bind above can serve the latest dictionary.
  const originalGet = ctx.get
  ctx.get = (name) => {
    if (name !== 'locale') return originalGet(name)
    return {
      register(namespace, id, dict) {
        localeCalls.push({ namespace, id, dict })
        if (id === 'zh') dicts.set(namespace, dict)
      },
      bind(namespace) { return (key, params) => pluginDict(namespace, key, params) }
    }
  }
  plugin.apply(ctx)
  return { registrations, localeCalls }
}

/* ------------------------------------------------------------------ */
/* Registration and manifest                                           */
/* ------------------------------------------------------------------ */

test('client registers one keyed ToolView per SQL host tool', async () => {
  const { plugin, window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  assert.ok(api, 'client exposes the ToolView test seam')

  // Host tool names, collected from the same registration sites the model sees.
  const libFiles = ['tools.js', 'tool-activity.js', 'tool-transaction.js', 'tool-table.js', 'tool-routine.js']
  const hostNames = new Set()
  for (const file of libFiles) {
    const source = await readFile(new URL('../lib/' + file, import.meta.url), 'utf8')
    for (const match of source.matchAll(/^\s*name: '(sql_[a-z_]+)'/gm)) hostNames.add(match[1])
  }
  assert.equal(hostNames.size, 13)
  assert.deepEqual([...api.TOOLVIEW_NAMES].sort(), [...hostNames].sort())

  const { registrations } = applyWithRecordedSlots(plugin)
  const views = registrations.filter((entry) => entry.spec.name === 'tool.call.toolview')
  assert.equal(views.length, 13)
  assert.deepEqual(views.map((entry) => entry.spec.key).sort(), [...hostNames].sort())
  assert.equal(new Set(views.map((entry) => entry.spec.key)).size, 13)
  for (const entry of views) {
    assert.equal(typeof entry.component, 'function', entry.spec.key)
    // Own keys never shadow a built-in view: no negative priority is needed.
    assert.equal(entry.spec.priority, undefined)
    const spec = api.TOOLVIEW_SPECS[entry.spec.key]
    assert.equal(typeof spec.icon, 'string')
    assert.ok(spec.icon.length > 0)
    assert.equal(typeof spec.summary, 'function')
  }
  // The settings registrations are still there beside the toolviews.
  assert.equal(registrations.filter((entry) => entry.spec.name === 'settings.section').length, 1)
  assert.equal(registrations.filter((entry) => entry.spec.name === 'settings.section.icon').length, 1)
})

test('client manifest orders official primitives before this bundle', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const client = manifest.dsh.client
  assert.equal(client.platform, 'web')
  assert.ok(Array.isArray(client.external))
  // 0.4: the bare package id is the empty Host root; components live behind
  // ./client, so both the exact request and its package-row alias are declared.
  assert.ok(client.external.includes('@deepseek-ai/dsh-client-ui-primitives/client'))
  assert.ok(client.external.includes('@deepseek-ai/dsh-client-ui-primitives'))
  assert.ok(Array.isArray(client.inject))
  assert.ok(client.inject.includes('@deepseek-ai/dsh-client-ui-tool'))
  assert.ok(client.inject.includes('@deepseek-ai/dsh-client-ui-settings'))
})

test('locale dictionaries cover every tool in Chinese and English', async () => {
  const { plugin } = await loadClientPlugin()
  const api = (await loadClientPlugin()).window.__DSH_SQL_TOOLVIEW_TEST__
  const { localeCalls } = applyWithRecordedSlots(plugin)
  assert.equal(localeCalls.length, 4)
  assert.deepEqual(localeCalls.map((call) => call.id).sort(), ['en', 'en-US', 'zh', 'zh-CN'])
  for (const call of localeCalls) assert.equal(call.namespace, 'dsh-sql')

  const zh = Object.fromEntries(localeCalls.filter((call) => call.id === 'zh').map((call) => [call.namespace, call.dict]))
  const en = Object.fromEntries(localeCalls.filter((call) => call.id === 'en').map((call) => [call.namespace, call.dict]))
  for (const name of api.TOOLVIEW_NAMES) {
    const key = 'tv.title.' + name
    assert.ok(typeof zh['dsh-sql'][key] === 'string' && zh['dsh-sql'][key].length > 0, 'zh ' + key)
    assert.ok(typeof en['dsh-sql'][key] === 'string' && en['dsh-sql'][key].length > 0, 'en ' + key)
    assert.notEqual(zh['dsh-sql'][key], key)
    assert.notEqual(en['dsh-sql'][key], key)
  }
  for (const key of ['tv.input', 'tv.sql', 'tv.output', 'tv.preparing', 'tv.inspect', 'tv.more']) {
    assert.ok(zh['dsh-sql'][key], 'zh ' + key)
    assert.ok(en['dsh-sql'][key], 'en ' + key)
  }
})

/* ------------------------------------------------------------------ */
/* Model: every tool, every stage                                      */
/* ------------------------------------------------------------------ */

const SAMPLE_ARGS = {
  sql_lifespan_control: { op: 'open', driver: 'sqlite', file: 'app.db', description: 'open the app database' },
  sql_access: { op: 'remember', instance: 'sql-2', description: 'remember the analytics connection' },
  sql_status: { description: 'list open SQL instances' },
  sql_query: { instance: 'sql-2', sql: 'select 1', description: 'read active users' },
  sql_exec: { instance: 'sql-2', sql: 'create table t (n integer)', description: 'create the items table' },
  sql_schema: { instance: 'sql-2', description: 'inspect the schema' },
  sql_admin: { instance: 'sql-2', op: 'analyze', table: 'items', description: 'analyze the items table' },
  sql_script: { instance: 'sql-2', op: 'import', file: 'items.csv', format: 'csv', table: 'items', description: 'import items from CSV' },
  sql_trigger: { instance: 'sql-2', op: 'create', name: 'items_ai', table: 'items', description: 'audit item inserts' },
  sql_activity: { instance: 'sql-2', op: 'list', description: 'list server sessions' },
  sql_transaction: { instance: 'sql-2', op: 'begin', description: 'begin a transaction' },
  sql_table: { instance: 'sql-2', op: 'create', name: 'items', description: 'add an items table' },
  sql_routine: { instance: 'sql-2', op: 'list', description: 'list PostgreSQL routines' }
}

test('every tool renders a model in preparing, start, result, error and stopped stages', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  const tZh = (key, params) => api.fallbackTv(key, params)
  const tEn = (key, params) => {
    const value = api.TOOLVIEW_EN[key] ?? key
    if (params === undefined) return value
    return value.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
  }

  for (const name of api.TOOLVIEW_NAMES) {
    const spec = api.TOOLVIEW_SPECS[name]
    const args = SAMPLE_ARGS[name]

    const preparing = api.sqlToolviewModel({ name, phase: 'preparing', args: argsOf(args) }, spec, tZh)
    assert.equal(preparing.state, 'preparing', name)
    assert.equal(preparing.running, true, name)
    assert.equal(preparing.expandable, false, name)
    assert.equal(preparing.title, api.TOOLVIEW_ZH['tv.title.' + name], name)
    assert.equal(preparing.summaryText, args.description, name)

    const started = api.sqlToolviewModel(startBlock(name, args), spec, tZh)
    assert.equal(started.state, 'running', name)
    assert.equal(started.running, true, name)
    assert.equal(started.expandable, true, name)
    assert.ok(started.inputText !== null && started.inputText.length > 0, name)
    assert.equal(started.outputText, null, name)
    assert.equal(started.summaryText, args.description, name)

    const ok = api.sqlToolviewModel(resultBlock(name, args, 'done\nreason: test'), spec, tZh)
    assert.equal(ok.state, 'ok', name)
    assert.equal(ok.running, false, name)
    assert.equal(ok.expandable, true, name)
    assert.equal(ok.outputText, 'done', name)
    assert.equal(ok.summaryText, args.description, name)
    assert.equal(ok.title, spec.name === name ? api.TOOLVIEW_ZH['tv.title.' + name] : ok.title)
    assert.equal(api.sqlToolviewModel(resultBlock(name, args, 'done'), spec, tEn).title, api.TOOLVIEW_EN['tv.title.' + name], name)

    const error = api.sqlToolviewModel(
      resultBlock(name, args, 'Error: relation "nope" does not exist\n    at parser', { isError: true }),
      spec,
      tZh
    )
    assert.equal(error.state, 'error', name)
    // The row still reads as the operation description; failure is carried by
    // the row state/color and the full error text stays in the expanded output.
    assert.equal(error.summaryText, args.description, name)
    assert.ok(error.outputText.includes('at parser'), name)

    const stopped = api.sqlToolviewModel(
      resultBlock(name, args, '', { error: { code: 'interrupted' }, content: [] }),
      spec,
      tZh
    )
    assert.equal(stopped.state, 'stopped', name)
    assert.equal(stopped.summaryText, args.description, name)
  }
})

/* ------------------------------------------------------------------ */
/* SQL-specific summaries and bodies                                   */
/* ------------------------------------------------------------------ */

test('sql_query shows the operation description in the row and keeps SQL + rows in the body', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  const block = resultBlock(
    'sql_query',
    { instance: 'sql-2', sql: 'select id, name from users where id = ?', params: [7], description: 'read user 7' },
    'sql-2 [postgresql] 127.0.0.1:5433/app: 1 row(s)\ncolumns: id, name\n[{"id":7,"name":"Ada"}]\nreason: read user 7'
  )
  const model = api.sqlToolviewModel(block, api.TOOLVIEW_SPECS.sql_query, api.fallbackTv)
  assert.equal(model.title, 'SQL 查询')
  assert.equal(model.state, 'ok')
  assert.equal(model.summaryText, 'read user 7')
  assert.equal(model.summaryText.includes('select'), false)
  assert.equal(model.summaryText.includes('sql-2'), false)
  assert.equal(model.expandable, true)
  assert.equal(model.inputLabelKey, 'tv.sql')
  assert.ok(model.inputText.includes('select id, name from users where id = ?'))
  assert.ok(model.inputText.includes('-- params: [7]'))
  assert.ok(model.outputText.includes('1 row(s)'))
  assert.ok(model.outputText.includes('"name": "Ada"'))
  assert.ok(model.outputText.includes('"id": 7'))
  assert.equal(model.outputText.includes('reason:'), false)
})

test('sql_exec uses its SQL as the input and keeps the description as the summary even on failure', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  const args = { instance: 'sql-1', sql: 'delete from nope where id = 1', description: 'clean up the stale test row' }
  const started = api.sqlToolviewModel(startBlock('sql_exec', args), api.TOOLVIEW_SPECS.sql_exec, api.fallbackTv)
  assert.equal(started.summaryText, 'clean up the stale test row')
  assert.equal(started.summaryText.includes('delete from'), false)
  assert.equal(started.inputLabelKey, 'tv.sql')

  const errorBlock = resultBlock(
    'sql_exec',
    args,
    'Error: no such table: nope\n    at Database.prepare',
    { isError: true }
  )
  const failed = api.sqlToolviewModel(errorBlock, api.TOOLVIEW_SPECS.sql_exec, api.fallbackTv)
  assert.equal(failed.state, 'error')
  assert.equal(failed.summaryText, 'clean up the stale test row')
  assert.equal(failed.outputText, 'Error: no such table: nope\n    at Database.prepare')
})

test('without a description, summaries fall back to instance, operation and target', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  const model = (name, args, block) => api.sqlToolviewModel(block ?? startBlock(name, args), api.TOOLVIEW_SPECS[name], api.fallbackTv).summaryText
  const bare = (args) => {
    const { description: _ignored, ...rest } = args
    return rest
  }

  assert.equal(model('sql_lifespan_control', { op: 'open', driver: 'sqlite', file: 'app.db' }), 'open · sqlite · app.db')
  assert.equal(
    api.sqlToolviewModel(
      resultBlock('sql_lifespan_control', { op: 'open', driver: 'sqlite', file: 'app.db' }, 'opened sqlite app.db as sql-3 (whitelisted)'),
      api.TOOLVIEW_SPECS.sql_lifespan_control,
      api.fallbackTv
    ).summaryText,
    'open · sqlite · app.db · → sql-3'
  )
  assert.equal(model('sql_lifespan_control', { op: 'close', id: 'sql-3' }), 'close · sql-3')
  assert.equal(model('sql_access', { op: 'remember', instance: 'sql-2' }), 'remember · sql-2')
  assert.equal(model('sql_schema', { instance: 'sql-2' }), 'sql-2 · 全部表')
  assert.equal(model('sql_schema', { instance: 'sql-2', table: 'app_*' }), 'sql-2 · app_*')
  assert.equal(model('sql_admin', { instance: 'sql-2', op: 'analyze', table: 'items' }), 'sql-2 · analyze · items')
  assert.equal(model('sql_script', bare(SAMPLE_ARGS.sql_script)), 'sql-2 · import · items.csv → items')
  assert.equal(model('sql_trigger', bare(SAMPLE_ARGS.sql_trigger)), 'sql-2 · create · items_ai · on items')
  assert.equal(model('sql_activity', { instance: 'sql-2', op: 'kill', id: 42, terminate: true }), 'sql-2 · kill · #42 · terminate')
  assert.equal(model('sql_transaction', { instance: 'sql-2', op: 'savepoint', name: 'sp1' }), 'sql-2 · savepoint · sp1')
  assert.equal(model('sql_table', bare(SAMPLE_ARGS.sql_table)), 'sql-2 · create · items')
  assert.equal(model('sql_routine', { instance: 'sql-2', op: 'create', name: 'add', arguments: 'a integer, b integer' }), 'sql-2 · create · add · (a integer, b integer)')
  assert.equal(model('sql_status', {}, resultBlock('sql_status', {}, '2 open instance(s)\n...')), '2 open instance(s)')

  // A legacy error without a description still gets a readable red summary.
  const noDescriptionError = api.sqlToolviewModel(
    resultBlock('sql_exec', { instance: 'sql-1', sql: 'delete from nope' }, 'Error: no such table: nope\n    at Database.prepare', { isError: true }),
    api.TOOLVIEW_SPECS.sql_exec,
    api.fallbackTv
  )
  assert.equal(noDescriptionError.state, 'error')
  assert.equal(noDescriptionError.summaryText, 'Error: no such table: nope')
})

test('raw operations show the description in the row and their SQL in the expanded SQL section', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  for (const name of ['sql_table', 'sql_trigger', 'sql_routine']) {
    const args = { instance: 'sql-1', op: 'raw', sql: 'create table raw_t (n integer)', description: 'add the raw audit table' }
    const model = api.sqlToolviewModel(startBlock(name, args), api.TOOLVIEW_SPECS[name], api.fallbackTv)
    assert.equal(model.summaryText, 'add the raw audit table', name)
    assert.equal(model.summaryText.includes('create table'), false, name)
    assert.equal(model.inputLabelKey, 'tv.sql', name)
    assert.equal(model.inputText, 'create table raw_t (n integer)', name)
  }
})

test('formatting strips the echoed reason, pretty-prints JSON lines and caps long output', async () => {
  const { window } = await loadClientPlugin()
  const api = window.__DSH_SQL_TOOLVIEW_TEST__
  assert.equal(api.tvFormatOutput('header\n[{"a":1}]\nreason: why'), 'header\n[\n  {\n    "a": 1\n  }\n]')
  assert.equal(api.tvFormatOutput('plain text'), 'plain text')
  assert.equal(api.tvFormatOutput('rows: 1\n{not json}\nreason: r'), 'rows: 1\n{not json}')

  const long = 'x'.repeat(api.TOOLVIEW_MAX_PREVIEW + 20)
  const model = api.sqlToolviewModel(resultBlock('sql_exec', SAMPLE_ARGS.sql_exec, long), api.TOOLVIEW_SPECS.sql_exec, api.fallbackTv)
  assert.ok(model.outputText.length > api.TOOLVIEW_MAX_PREVIEW)
  assert.ok(model.outputText.includes('20 个字符未显示'))
  assert.equal(model.outputText.startsWith('x'.repeat(api.TOOLVIEW_MAX_PREVIEW)), true)
})

/* ------------------------------------------------------------------ */
/* Rendered tree with official primitives stubbed                      */
/* ------------------------------------------------------------------ */

function expand(node) {
  if (node === null || node === undefined || node === false || node === true) return []
  if (Array.isArray(node)) return node.flatMap(expand)
  if (typeof node === 'string' || typeof node === 'number') return [{ text: String(node) }]
  if (typeof node.type === 'function') {
    const children = node.children.length === 1 ? node.children[0] : node.children
    return expand(node.type({ ...node.props, children }))
  }
  return [{
    type: node.type,
    props: node.props ?? {},
    children: (node.children ?? []).flatMap(expand)
  }]
}

function textOf(nodes) {
  return nodes.map((node) => (node.text !== undefined ? node.text : textOf(node.children ?? []))).join('')
}

function findAll(nodes, predicate) {
  const found = []
  const visit = (list) => {
    for (const node of list) {
      if (node.props !== undefined && predicate(node)) found.push(node)
      if (node.children !== undefined) visit(node.children)
    }
  }
  visit(nodes)
  return found
}

test('rendered ToolView uses the official DisclosureRow/InspectButton and expands to SQL + rows', async () => {
  const { plugin } = await loadClientPlugin({ primitives: true })
  const { registrations } = applyWithRecordedSlots(plugin)
  const view = registrations.find((entry) => entry.spec.name === 'tool.call.toolview' && entry.spec.key === 'sql_query').component
  const block = resultBlock(
    'sql_query',
    { instance: 'sql-2', sql: 'select id, name from users', description: 'list users' },
    'sql-2 [postgresql] db: 1 row(s)\ncolumns: id, name\n[{"id":7,"name":"Ada"}]\nreason: list users'
  )

  const collapsedProps = { toolName: 'sql_query', block, useDisclosure: () => ({ expanded: false, toggle() {} }), inspect: () => {} }
  const collapsed = expand(view(collapsedProps))
  const collapsedText = textOf(collapsed)
  assert.ok(collapsedText.includes('SQL 查询'))
  // Collapsed: the operation description, never the SQL or the result.
  assert.ok(collapsedText.includes('list users'))
  assert.equal(collapsedText.includes('select id, name from users'), false)
  assert.equal(collapsedText.includes('"name": "Ada"'), false)
  assert.equal(collapsedText.includes('sql-tv-row'), false) // class names live in props, not text
  const row = findAll(collapsed, (node) => node.props['data-disclosure-row'] === 'true')
  assert.equal(row.length, 1)
  assert.equal(row[0].props['data-open'], 'false')
  assert.equal(row[0].props['data-expandable'], 'true')
  // The official icon component is rendered inside the row's icon slot.
  assert.equal(findAll(collapsed, (node) => node.props['data-stub-icon'] === 'true').length, 1)
  const root = findAll(collapsed, (node) => node.props['data-tool'] === 'sql_query' && node.props['data-state'] === 'ok')
  assert.equal(root.length, 1)

  const expandedProps = { ...collapsedProps, useDisclosure: () => ({ expanded: true, toggle() {} }) }
  const expanded = expand(view(expandedProps))
  const expandedText = textOf(expanded)
  assert.ok(expandedText.includes('SQL'))
  assert.ok(expandedText.includes('select id, name from users'))
  assert.ok(expandedText.includes('输出'))
  assert.ok(expandedText.includes('"name": "Ada"'))
  assert.ok(expandedText.includes('1 row(s)'))
  assert.equal(expandedText.includes('reason: list users'), false)
  const inspectButton = findAll(expanded, (node) => node.props['data-inspect-button'] === 'true')
  assert.equal(inspectButton.length, 1)
  assert.equal(textOf([inspectButton[0]]), '检查')
})

test('an error result keeps the operation description as the red summary and shows the full error once expanded', async () => {
  const { plugin } = await loadClientPlugin({ primitives: true })
  const { registrations } = applyWithRecordedSlots(plugin)
  const view = registrations.find((entry) => entry.spec.name === 'tool.call.toolview' && entry.spec.key === 'sql_exec').component
  const block = resultBlock(
    'sql_exec',
    { instance: 'sql-1', sql: 'delete from nope', description: 'delete the stale rows' },
    'Error: no such table: nope\n    at Database.prepare',
    { isError: true }
  )
  const tree = expand(view({ toolName: 'sql_exec', block, useDisclosure: () => ({ expanded: true, toggle() {} }) }))
  const text = textOf(tree)
  assert.ok(text.includes('delete the stale rows'))
  assert.ok(text.includes('Error: no such table: nope'))
  assert.ok(text.includes('at Database.prepare'))
  const root = findAll(tree, (node) => node.props['data-tool'] === 'sql_exec' && node.props['data-state'] === 'error')
  assert.equal(root.length, 1)
  // The collapsed summary is still the description, colored as an error.
  const summary = findAll(tree, (node) => typeof node.props['className'] === 'string' && node.props['className'].includes('sql-tv-summary'))
  assert.equal(summary.length, 1)
  assert.equal(textOf([summary[0]]), 'delete the stale rows')
  assert.ok(summary[0].props['className'].includes('sql-tv-error'))
  // The output text carries data-error so the card uses the error color.
  const errorText = findAll(tree, (node) => node.props['data-error'] === true)
  assert.equal(errorText.length, 1)
})

test('without the primitives package the view falls back to a plain title + summary row', async () => {
  const { plugin } = await loadClientPlugin()
  const { registrations } = applyWithRecordedSlots(plugin)
  const view = registrations.find((entry) => entry.spec.name === 'tool.call.toolview' && entry.spec.key === 'sql_schema').component
  const tree = expand(view({
    toolName: 'sql_schema',
    block: startBlock('sql_schema', { instance: 'sql-2', table: 'app_*', description: 'inspect the app tables' }),
    useDisclosure: () => ({ expanded: true, toggle() {} })
  }))
  const text = textOf(tree)
  assert.ok(text.includes('表结构'))
  assert.ok(text.includes('inspect the app tables'))
  assert.equal(text.includes('app_*'), false)
  const root = findAll(tree, (node) => node.props['class'] === undefined && node.props['className'] === 'sql-tv-root')
  assert.equal(root.length, 1)
  assert.equal(findAll(tree, (node) => node.props['data-disclosure-row'] === 'true').length, 0)
})

test('DSH 0.4 layout: the empty Host root is skipped and ./client supplies the ToolView atoms', async () => {
  // 0.4: the bare package id resolves to the empty Host entry ({ apply }); the
  // browser components only live behind the ./client export.
  const { plugin, requested } = await loadClientPlugin({ primitives: true, rootEmpty: true })
  assert.deepEqual(
    requested.filter((id) => id.includes('primitives')),
    ['@deepseek-ai/dsh-client-ui-primitives/client']
  )
  const { registrations } = applyWithRecordedSlots(plugin)
  const view = registrations.find((entry) => entry.spec.name === 'tool.call.toolview' && entry.spec.key === 'sql_query').component
  const block = resultBlock(
    'sql_query',
    { instance: 'sql-2', sql: 'select id, name from users', description: 'list users' },
    'sql-2 [postgresql] db: 1 row(s)\ncolumns: id, name\n[{"id":7,"name":"Ada"}]\nreason: list users'
  )
  const tree = expand(view({ toolName: 'sql_query', block, useDisclosure: () => ({ expanded: true, toggle() {} }) }))
  const text = textOf(tree)
  assert.ok(text.includes('SQL 查询'))
  assert.ok(text.includes('list users'))
  assert.ok(text.includes('"name": "Ada"'))
  assert.equal(findAll(tree, (node) => node.props['data-disclosure-row'] === 'true').length, 1)
  assert.ok(findAll(tree, (node) => node.props['data-stub-icon'] === 'true').length >= 1)
  assert.equal(findAll(tree, (node) => node.props['data-tool'] === 'sql_query' && node.props['data-state'] === 'ok').length, 1)
})

test('older hosts without the ./client subpath still resolve the bare primitives package', async () => {
  const { plugin, requested } = await loadClientPlugin({ primitives: true, clientSubpath: false })
  assert.deepEqual(
    requested.filter((id) => id.includes('primitives')),
    ['@deepseek-ai/dsh-client-ui-primitives/client', '@deepseek-ai/dsh-client-ui-primitives']
  )
  const { registrations } = applyWithRecordedSlots(plugin)
  const view = registrations.find((entry) => entry.spec.name === 'tool.call.toolview' && entry.spec.key === 'sql_exec').component
  const tree = expand(view({
    toolName: 'sql_exec',
    block: startBlock('sql_exec', { instance: 'sql-1', sql: 'create table t (n integer)' }),
    useDisclosure: () => ({ expanded: true, toggle() {} })
  }))
  assert.ok(textOf(tree).includes('SQL 执行'))
  assert.equal(findAll(tree, (node) => node.props['data-disclosure-row'] === 'true').length, 1)
})
