/**
 * Client-half render test.
 *
 * The browser runtime is replaced with a tiny hook stub plus a tree renderer,
 * which is enough to prove the two-tab layout: both tabs render, the first one
 * is selected by default, and switching swaps the settings panel for the
 * whitelist panel. No DOM, no React package, no network.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

const HASH_A = 'a'.repeat(64)

const SETTINGS = {
  maxRows: 120,
  maxBytes: 262144,
  maxTables: 40,
  maxFileRows: 100000,
  busyTimeoutMs: 5000,
  connectTimeoutMs: 10000,
  allowOutsideWorkspace: false,
  mysqlAllowPublicKeyRetrieval: false,
  mysqlSsl: false,
  mysqlSslRejectUnauthorized: true
}

const WHITELIST = {
  ok: true,
  accessFile: 'C:/tmp/dsh-sql/access.json',
  count: 1,
  entries: [{
    hash: HASH_A,
    driver: 'sqlite',
    target: 'C:/work/test.db',
    addedAt: '2026-01-02T03:04:05.000Z',
    note: 'demo note'
  }]
}

/* ------------------------------------------------------------------ */
/* Minimal hook runtime                                                */
/* ------------------------------------------------------------------ */

let cells = []
let cursor = 0
let pendingEffects = []
let firstRender = true

const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  Fragment: Symbol('Fragment'),
  useState(initial) {
    const index = cursor++
    if (cells[index] === undefined) cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    const cell = cells[index]
    const set = (next) => {
      cell.value = typeof next === 'function' ? next(cell.value) : next
    }
    return [cell.value, set]
  },
  useEffect(effect) {
    pendingEffects.push(effect)
  },
  useRef(initial) {
    const index = cursor++
    if (cells[index] === undefined) cells[index] = { value: { current: initial } }
    return cells[index].value
  },
  Component: class {
    constructor(props) {
      this.props = props
    }
  }
}

function requireStub(name) {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
}

/* ------------------------------------------------------------------ */
/* Tiny tree renderer                                                  */
/* ------------------------------------------------------------------ */

/** Expand a React-element-like tree, invoking function components. */
function flatten(node) {
  if (node === null || node === undefined || node === true || node === false) return []
  if (Array.isArray(node)) return node.flatMap(flatten)
  if (typeof node === 'string' || typeof node === 'number') return [{ text: String(node) }]
  if (typeof node.type === 'function') return flatten(node.type(node.props ?? {}))
  if (node.type === React.Fragment) return (node.children ?? []).flatMap(flatten)
  return [{
    tag: node.type,
    props: node.props ?? {},
    children: (node.children ?? []).flatMap(flatten)
  }]
}

/** Concatenate the text of a rendered subtree. */
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (node.text !== undefined) return node.text
  return (node.children ?? []).map(textOf).join('')
}

/** Every node matching a predicate. */
function findAll(nodes, predicate) {
  const found = []
  const visit = (list) => {
    for (const node of list) {
      if (predicate(node)) found.push(node)
      if (node.children !== undefined) visit(node.children)
    }
  }
  visit(nodes)
  return found
}

/** Wait for the page's fetches / state updates to settle. */
async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

/* ------------------------------------------------------------------ */
/* Test                                                               */
/* ------------------------------------------------------------------ */

test('the settings page renders both tabs and switching shows each panel', async () => {
  const fetchCalls = []
  const fakeFetch = async (url, options = {}) => {
    fetchCalls.push({ url: String(url), options })
    if (String(url) === '/dsh-sql/api/access') return { ok: true, status: 200, json: async () => WHITELIST }
    if (String(url) === '/dsh-sql/api/settings') return { ok: true, status: 200, json: async () => ({ ok: true, settings: SETTINGS }) }
    if (String(url) === '/dsh-sql/api/access/forget') {
      return { ok: true, status: 200, json: async () => ({ ok: true, removed: true, count: 0 }) }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'unexpected ' + String(url) }) }
  }

  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  globalThis.fetch = fakeFetch
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) {
        assert.equal(definition.id, '@qeggs-dev/dsh-sql')
        globalThis.__DSH_SQL_PLUGIN__ = definition.factory(requireStub)
      }
    }
  }

  try {
    // Module evaluation caches; this file loads the Client half exactly once.
    await import('../client.js')
    const plugin = globalThis.__DSH_SQL_PLUGIN__
    assert.deepEqual(plugin.inject, ['slots'])

    const registered = []
    plugin.apply({
      slots: {
        inject(_name, register) { register() },
        register(definition, component) {
          registered.push({ definition, component })
          return { dispose() {} }
        }
      }
    })
    assert.equal(registered.filter((entry) => entry.definition.name === 'settings.section').length, 1)
    assert.equal(registered.filter((entry) => entry.definition.name === 'settings.section.icon').length, 1)
    const toolviews = registered.filter((entry) => entry.definition.name === 'tool.call.toolview')
    assert.equal(toolviews.length, 13)
    assert.equal(new Set(toolviews.map((entry) => entry.definition.key)).size, 13)
    assert.equal(registered.length, 15)
    const seam = globalThis.window.__DSH_SQL_ACCESS_TEST__

    /** Render the whole page, running its mount effect on the first pass. */
    const renderPage = () => {
      cursor = 0
      pendingEffects = []
      const tree = flatten({ type: seam.Page, props: {}, children: [] })
      if (firstRender) {
        firstRender = false
        const effects = pendingEffects
        pendingEffects = []
        for (const effect of effects) effect()
      }
      return tree
    }

    renderPage()
    await flush()
    const general = renderPage()
    const generalText = textOf({ children: general })

    // Exactly two tabs, `常规` first and selected by default.
    const generalTabs = findAll(general, (node) => node.props?.role === 'tab')
    assert.equal(generalTabs.length, 2)
    assert.deepEqual(generalTabs.map((tab) => textOf(tab)), ['常规', '白名单'])
    assert.equal(generalTabs[0].props['aria-selected'], 'true')
    assert.equal(generalTabs[1].props['aria-selected'], 'false')

    // Tab 1 is the runtime constants editor with both buttons.
    assert.ok(generalText.includes('运行参数'))
    assert.ok(generalText.includes('保存参数'))
    assert.ok(generalText.includes('刷新'))
    assert.ok(generalText.includes('结果行数上限'))
    assert.ok(generalText.includes('MySQL 启用 TLS'))
    // The whitelist panel is not mounted on the `常规` tab.
    assert.equal(generalText.includes('C:/work/test.db'), false)
    assert.equal(generalText.includes('白名单文件：'), false)

    // Both routes were read on mount.
    assert.equal(fetchCalls.filter((call) => call.url === '/dsh-sql/api/access').length, 1)
    assert.equal(fetchCalls.filter((call) => call.url === '/dsh-sql/api/settings').length, 1)

    // Switch to `白名单`.
    generalTabs[1].props.onClick()
    await flush()
    const whitelist = renderPage()
    const whitelistText = textOf({ children: whitelist })
    const whitelistTabs = findAll(whitelist, (node) => node.props?.role === 'tab')
    assert.equal(whitelistTabs.length, 2)
    assert.equal(whitelistTabs[0].props['aria-selected'], 'false')
    assert.equal(whitelistTabs[1].props['aria-selected'], 'true')
    assert.ok(whitelistText.includes('已授权连接'))
    assert.ok(whitelistText.includes('C:/work/test.db'))
    assert.ok(whitelistText.includes('demo note'))
    assert.ok(whitelistText.includes('aaaaaaaaaaaa…'))
    assert.ok(whitelistText.includes('移除'))
    assert.ok(whitelistText.includes('刷新'))
    assert.equal(whitelistText.includes('保存参数'), false)
    assert.equal(whitelistText.includes('结果行数上限'), false)

    // Switch back to `常规`.
    whitelistTabs[0].props.onClick()
    await flush()
    const back = renderPage()
    const backText = textOf({ children: back })
    assert.ok(backText.includes('保存参数'))
    assert.equal(backText.includes('白名单文件：'), false)
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})
