/**
 * `@qeggs-dev/dsh-sql` — Client half.
 *
 * One Settings section, `SQL 白名单`, with two tabs:
 *
 * - `常规` — a runtime-settings editor for the limits and MySQL/TLS switches;
 * - `白名单` — the persisted connection-access whitelist, where each entry can
 *   be removed.
 *
 * Data comes from the Host routes under `/dsh-sql/api`; the Client owns no
 * state beyond the current form drafts. Visual language follows the Host
 * settings pages: theme tokens only (`--dsw-alias-*`), 12–15px type, 8–10px
 * radii, one-line intro under a 15px heading, tabs like the other plugin
 * settings pages, and the Settings nav glyph in `settings.section.icon`.
 */

window.__ModuleLoader__.load({
  id: '@qeggs-dev/dsh-sql',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const useState = typeof React.useState === 'function' ? React.useState : (initial) => [initial, () => {}]
    const useEffect = typeof React.useEffect === 'function' ? React.useEffect : () => {}
    const useRef = typeof React.useRef === 'function' ? React.useRef : (initial) => ({ current: initial })

    /** React.memo / forwardRef components are objects, not functions. */
    function primitiveComponent(value) {
      return typeof value === 'function' || (typeof value === 'object' && value !== null)
    }

    // Official ToolView atoms (disclosure row, inspect button, icons).
    //
    // Use the `./client` export first: the bare package root is the empty Host
    // entry (`apply` only) in DSH 0.4, while the browser components live in the
    // `./client` subpath. Older 0.3 hosts may only answer the bare package id,
    // so fall back to it when the subpath is missing or has no DisclosureRow.
    // Keep an empty bag when neither resolves, so the plain fallback renders.
    let Primitives = {}
    try {
      const clientPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
      if (primitiveComponent(clientPrimitives?.DisclosureRow)) Primitives = clientPrimitives
    } catch {
      // No /client subpath in this host: try the bare package id below.
    }
    if (!primitiveComponent(Primitives.DisclosureRow)) {
      try {
        const rootPrimitives = require('@deepseek-ai/dsh-client-ui-primitives')
        if (primitiveComponent(rootPrimitives?.DisclosureRow)) Primitives = rootPrimitives
      } catch {
        // Keep the empty bag.
      }
    }

    /** Route prefix owned by the Host half. */
    const API = '/dsh-sql/api'

    /** Section id shared by the page and its nav icon. */
    const SECTION_ID = 'sql-access'
    const SECTION_ORDER = 24
    const SECTION_LABEL = 'SQL 白名单'

    /** Settings page tabs, in display order; `常规` is the default. */
    const TABS = [
      { id: 'general', label: '常规' },
      { id: 'whitelist', label: '白名单' }
    ]

    /* ------------------------------------------------------------------ */
    /* Settings fields                                                     */
    /* ------------------------------------------------------------------ */

    /**
     * Editable runtime constants. The keys, kinds and minimums mirror
     * `lib/settings-store.js`; the Client validates locally only to give an
     * immediate message, the Host is still the authority.
     */
    const SETTINGS_FIELDS = [
      { key: 'maxRows', kind: 'number', min: 1, label: '结果行数上限', hint: '单条查询最多返回的行数（maxRows）' },
      { key: 'maxBytes', kind: 'number', min: 1024, label: '结果字节上限', hint: '单条结果最多占用的字节数（maxBytes）' },
      { key: 'maxTables', kind: 'number', min: 1, label: '元数据表上限', hint: 'schema 列表最多返回的表数（maxTables）' },
      { key: 'maxFileRows', kind: 'number', min: 1, label: '脚本回读行数上限', hint: '导入 / 导出最多读取的行数（maxFileRows）' },
      { key: 'busyTimeoutMs', kind: 'number', min: 0, label: 'SQLite 忙等待（毫秒）', hint: '遇到锁时等待多久（busyTimeoutMs）' },
      { key: 'connectTimeoutMs', kind: 'number', min: 1000, label: '连接超时（毫秒）', hint: 'MySQL / PostgreSQL 连接超时（connectTimeoutMs）' },
      { key: 'allowOutsideWorkspace', kind: 'boolean', label: '允许工作区外的 SQLite 文件', hint: '开启后可以打开会话目录之外的文件（allowOutsideWorkspace）' },
      { key: 'mysqlAllowPublicKeyRetrieval', kind: 'boolean', label: 'MySQL 允许抓取公钥', hint: 'caching_sha2_password 且无 TLS 时需要（mysqlAllowPublicKeyRetrieval）' },
      { key: 'mysqlSsl', kind: 'boolean', label: 'MySQL 启用 TLS', hint: '为 MySQL 连接启用 TLS（mysqlSsl）' },
      { key: 'mysqlSslRejectUnauthorized', kind: 'boolean', label: 'MySQL 校验证书', hint: '启用 TLS 时校验证书链（mysqlSslRejectUnauthorized）' }
    ]

    /* ------------------------------------------------------------------ */
    /* Formatting helpers                                                  */
    /* ------------------------------------------------------------------ */

    /**
     * Short message from an unknown error.
     *
     * @param {unknown} error - thrown value.
     * @returns {string} message.
     */
    function messageOf(error) {
      if (error instanceof Error) return error.message
      return String(error)
    }

    /**
     * Format an ISO timestamp as local `YYYY-MM-DD HH:mm:ss`.
     *
     * @param {unknown} value - stored `addedAt`.
     * @returns {string} local date-time, `—` when absent/unparseable.
     */
    function formatAddedAt(value) {
      if (typeof value !== 'string' || value.trim() === '') return '—'
      const ms = Date.parse(value)
      if (!Number.isFinite(ms)) return value
      const date = new Date(ms)
      const pad = (number) => String(number).padStart(2, '0')
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    }

    /**
     * Abbreviate a hash to its first 12 characters.
     *
     * @param {unknown} value - identity hash.
     * @returns {string} short hash.
     */
    function shortHash(value) {
      const text = typeof value === 'string' ? value : ''
      if (text === '') return '—'
      return text.length > 12 ? text.slice(0, 12) + '…' : text
    }

    /**
     * Turn a settings payload into editable drafts.
     *
     * @param {Record<string, unknown>} settings - effective settings.
     * @returns {Record<string, string | boolean>} drafts.
     */
    function draftFromSettings(settings) {
      const source = settings !== null && typeof settings === 'object' ? settings : {}
      const draft = {}
      for (const field of SETTINGS_FIELDS) {
        draft[field.key] = field.kind === 'boolean' ? source[field.key] === true : String(source[field.key] ?? '')
      }
      return draft
    }

    /** Read one API response, mapping a non-2xx body to an Error. */
    function readJson(response) {
      return response.json().then((body) => {
        if (!response.ok) {
          throw new Error(body !== null && typeof body === 'object' && typeof body.error === 'string'
            ? body.error
            : 'HTTP ' + response.status)
        }
        return body
      })
    }

    /* ------------------------------------------------------------------ */
    /* Styles                                                              */
    /* ------------------------------------------------------------------ */

    const palette = {
      text: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      tertiary: 'var(--dsw-alias-label-tertiary)',
      border: 'var(--dsw-alias-border-l1)',
      strongBorder: 'var(--dsw-alias-border-l2)',
      base: 'var(--dsw-alias-bg-base)',
      surface: 'var(--dsw-alias-bg-layer-1)',
      surface2: 'var(--dsw-alias-bg-layer-2)',
      brand: 'var(--dsw-alias-brand-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      error: 'var(--dsw-alias-state-error-primary)'
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 0 28px' },
      titleRow: { display: 'flex', alignItems: 'center', gap: '8px' },
      mark: { display: 'flex', color: palette.brand, flex: 'none' },
      heading: { margin: 0, fontSize: '15px', fontWeight: 600, color: palette.text },
      intro: { margin: 0, fontSize: '13px', lineHeight: 1.6, color: palette.secondary },
      card: { border: '1px solid ' + palette.border, borderRadius: '10px', background: palette.base, padding: '12px 14px' },
      cardHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px', marginBottom: '10px' },
      cardTitle: { margin: 0, fontSize: '13px', fontWeight: 600, color: palette.text },
      hint: { margin: 0, fontSize: '12px', lineHeight: 1.5, color: palette.secondary },
      tablist: { display: 'flex', gap: '2px', borderBottom: '1px solid ' + palette.border },
      tabButton: (active) => ({
        font: 'inherit', fontSize: '12.5px', lineHeight: '20px', padding: '5px 12px',
        border: 'none',
        borderBottom: '2px solid ' + (active ? 'var(--dsw-alias-state-business-primary)' : 'transparent'),
        background: 'transparent',
        color: active ? palette.text : palette.secondary,
        fontWeight: active ? 600 : 400,
        cursor: 'pointer'
      }),
      button: (primary) => ({
        font: 'inherit', fontSize: '12px', lineHeight: '20px', padding: '3px 12px', cursor: 'pointer',
        border: '1px solid ' + (primary ? 'transparent' : palette.strongBorder),
        borderRadius: '7px',
        background: primary ? 'var(--dsw-alias-state-business-primary)' : palette.surface,
        color: primary ? '#ffffff' : palette.text
      }),
      dangerButton: {
        font: 'inherit', fontSize: '12px', lineHeight: '20px', padding: '2px 10px', cursor: 'pointer',
        border: '1px solid ' + palette.strongBorder, borderRadius: '7px',
        background: 'transparent', color: palette.error
      },
      saveRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', marginTop: '12px' },
      inlineNotice: { fontSize: '12px', lineHeight: 1.5, color: palette.success, overflowWrap: 'anywhere' },
      inlineError: { fontSize: '12px', lineHeight: 1.5, color: palette.error, overflowWrap: 'anywhere' },
      badge: {
        display: 'inline-block', padding: '0 5px', border: '1px solid ' + palette.border,
        borderRadius: '5px', fontSize: '11px', color: palette.secondary
      },
      empty: { padding: '22px 12px', textAlign: 'center', fontSize: '12.5px', lineHeight: 1.6, color: palette.secondary },
      footer: { fontSize: '11.5px', lineHeight: 1.6, color: palette.tertiary, overflowWrap: 'anywhere' }
    }

    /**
     * Styles copied from the official Settings rows and switch (same theme
     * tokens, type scale, spacing and 36x20 switch geometry). Using local class
     * names keeps the page independent of the shell's hashed class names while
     * looking identical to its own sections.
     */
    const SETTINGS_CSS = [
      '.dsh-sql-section { display: flex; flex-direction: column; width: 100%; min-width: 0; }',
      '.dsh-sql-row { display: flex; justify-content: space-between; align-items: center; gap: 24px; padding: 16px 0; border-bottom: .5px solid var(--dsw-alias-border-l2); min-width: 0; }',
      '.dsh-sql-row:last-of-type { border-bottom: none; }',
      '.dsh-sql-row-text { min-width: 0; }',
      '.dsh-sql-title { font-size: 14px; line-height: 20px; color: var(--dsw-alias-label-primary, inherit); }',
      '.dsh-sql-desc { margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }',
      '.dsh-sql-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }',
      '.dsh-sql-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }',
      '.dsh-sql-switch:disabled { cursor: default; opacity: .5; }',
      '.dsh-sql-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }',
      '.dsh-sql-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform .12s; }',
      '.dsh-sql-switch[aria-checked="false"] .dsh-sql-thumb { background: var(--dsw-alias-switch-thumb); }',
      '.dsh-sql-switch[aria-checked="true"] .dsh-sql-thumb { transform: translate(16px); }',
      '.dsh-sql-input { box-sizing: border-box; width: 140px; flex: 0 0 auto; font: inherit; font-size: 13px; line-height: 18px; padding: 4px 8px; color: inherit; background: var(--dsw-alias-bg-base, transparent); border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; }',
      '.dsh-sql-input:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }',
      '.dsh-sql-access-list { display: flex; flex-direction: column; width: 100%; min-width: 0; }',
      '.dsh-sql-access-row { display: flex; flex-direction: column; gap: 4px; padding: 12px 0; border-bottom: .5px solid var(--dsw-alias-border-l2); min-width: 0; }',
      '.dsh-sql-access-row:last-of-type { border-bottom: none; }',
      '.dsh-sql-access-main { display: flex; align-items: center; gap: 8px; min-width: 0; }',
      '.dsh-sql-access-target { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; }',
      '.dsh-sql-access-meta { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }',
      '.dsh-sql-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }',
    ].join('\n')

    /** Append the settings stylesheet once; no-op outside a browser. */
    function installStyles() {
      if (typeof document === 'undefined' || document.head === undefined) return
      if (document.getElementById('dsh-sql-settings-style') !== null) return
      const element = document.createElement('style')
      element.id = 'dsh-sql-settings-style'
      element.textContent = SETTINGS_CSS
      document.head.appendChild(element)
    }

    /**
     * The settings nav glyph: a database cylinder with a small shield.
     *
     * @param {{ size?: number }} props - slot props.
     * @returns {object} SVG element.
     */
    function SqlAccessIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': 'true'
      },
      // Cylinder: top ellipse, body outline and the middle ring.
      h('ellipse', { cx: 5.4, cy: 3.5, rx: 3.5, ry: 1.4 }),
      h('path', { d: 'M1.9 3.5v8c0 .77 1.57 1.4 3.5 1.4.9 0 1.73-.16 2.36-.43' }),
      h('path', { d: 'M1.9 7.5c0 .77 1.57 1.4 3.5 1.4.48 0 .94-.05 1.36-.13' }),
      // Shield with a check mark, overlapping the cylinder's lower right.
      h('path', { d: 'M11.2 7l2.9 1.1v2.1c0 1.7-1.1 2.9-2.9 3.5-1.8-.6-2.9-1.8-2.9-3.5V8.1z' }),
      h('path', { d: 'M10.2 10.7l.85.85 1.55-1.6' })
      )
    }

    /* ------------------------------------------------------------------ */
    /* Components                                                          */
    /* ------------------------------------------------------------------ */

    /**
     * The tab bar: exactly two local tabs, `常规` first.
     *
     * @param {{ tab: string, onChange: (id: string) => void }} props - active id and switcher.
     * @returns {object} React element.
     */
    function TabBar(props) {
      return h('div', { role: 'tablist', style: styles.tablist },
        TABS.map((tab) => h('button', {
          key: tab.id,
          type: 'button',
          role: 'tab',
          'aria-selected': props.tab === tab.id ? 'true' : 'false',
          onClick: () => { if (typeof props.onChange === 'function') props.onChange(tab.id) },
          style: styles.tabButton(props.tab === tab.id)
        }, tab.label))
      )
    }

    /** Official-style toggle switch (button[role=switch] with a thumb). */
    function Toggle(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        className: 'dsh-sql-switch',
        'aria-checked': props.checked === true ? 'true' : 'false',
        'aria-label': props.label,
        disabled: props.disabled === true,
        onClick: () => { if (typeof props.onChange === 'function') props.onChange(props.checked !== true) }
      }, h('span', { className: 'dsh-sql-thumb' }))
    }

    /**
     * The runtime-settings panel, laid out like the official Settings rows:
     * title + description on the left, one control on the right.
     *
     * @param {object} props - draft, callbacks and status text.
     * @returns {object} React element.
     */
    function SettingsPanel(props) {
      const { draft, loading, saving, notice, error, onDraft, onSave, onRefresh } = props
      return h('div', { className: 'dsh-sql-section' },
        h('h4', { style: styles.cardTitle }, '运行参数'),
        h('p', { style: { ...styles.hint, margin: '4px 0 0' } },
          '覆盖 bundle 配置里的默认值，保存后立即生效；运行中的插件会用新的上限，无需重启。'),
        SETTINGS_FIELDS.map((field) => h('div', { key: field.key, className: 'dsh-sql-row' },
          h('div', { className: 'dsh-sql-row-text' },
            h('div', { className: 'dsh-sql-title' }, field.label),
            h('div', { className: 'dsh-sql-desc' }, field.hint)
          ),
          field.kind === 'boolean'
            ? h(Toggle, {
              checked: draft[field.key] === true,
              label: field.label,
              disabled: saving === true || loading === true,
              onChange: (next) => { if (typeof onDraft === 'function') onDraft(field.key, next) }
            })
            : h('input', {
              type: 'number',
              min: field.min,
              step: 1,
              className: 'dsh-sql-input',
              value: draft[field.key] === undefined ? '' : draft[field.key],
              onChange: (event) => { if (typeof onDraft === 'function') onDraft(field.key, event.target.value) },
              'aria-label': field.label
            })
        )),
        h('div', { style: styles.saveRow },
          h('button', { type: 'button', style: styles.button(true), disabled: saving === true, onClick: onSave },
            saving === true ? '保存中…' : '保存参数'),
          h('button', { type: 'button', style: styles.button(false), disabled: saving === true || loading === true, onClick: onRefresh },
            loading === true ? '刷新中…' : '刷新'),
          notice === '' || notice === undefined ? null : h('span', { style: styles.inlineNotice }, notice),
          error === '' || error === undefined ? null : h('span', { style: styles.inlineError }, error)
        )
      )
    }

    /**
     * The whitelist panel.
     *
     * @param {object} props - entries, status and callbacks.
     * @returns {object} React element.
     */
    function AccessPanel(props) {
      const { access, loading, removing, notice, error, onRemove, onRefresh } = props
      const entries = access !== null && typeof access === 'object' && Array.isArray(access.entries)
        ? access.entries
        : []
      return h('div', { className: 'dsh-sql-section' },
        h('div', { style: styles.cardHead },
          h('h4', { style: styles.cardTitle },
            '已授权连接',
            h('span', { style: { ...styles.hint, marginLeft: '8px' } }, '共 ' + entries.length + ' 条')
          ),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' } },
            h('span', { style: styles.hint }, '移除后同一连接的下次打开需要重新审批'),
            h('button', { type: 'button', style: styles.button(false), disabled: loading === true, onClick: onRefresh },
              loading === true ? '刷新中…' : '刷新')
          )
        ),
        notice === '' || notice === undefined ? null : h('div', { style: { ...styles.inlineNotice, marginBottom: '8px' } }, notice),
        error === '' || error === undefined ? null : h('div', { style: { ...styles.inlineError, marginBottom: '8px' } }, error),
        loading === true && access === null
          ? h('div', { style: styles.empty }, '正在读取白名单…')
          : entries.length === 0
            ? h('div', { style: styles.empty },
              '白名单为空。经审批的 sql_access remember 后，连接会出现在这里，下次打开时跳过审批卡片。')
            : h('div', { className: 'dsh-sql-access-list' },
              entries.map((entry) => {
                const hash = typeof entry?.hash === 'string' ? entry.hash : ''
                const busy = removing !== '' && removing === hash
                const target = entry?.target === undefined || entry?.target === null ? '—' : String(entry.target)
                const note = entry?.note === undefined || entry?.note === null || String(entry.note) === ''
                  ? '—'
                  : String(entry.note)
                return h('div', { key: hash !== '' ? hash : JSON.stringify(entry), className: 'dsh-sql-access-row' },
                  h('div', { className: 'dsh-sql-access-main' },
                    h('span', { style: styles.badge }, String(entry?.driver ?? '—')),
                    h('span', { className: 'dsh-sql-access-target', title: target }, target),
                    h('button', {
                      type: 'button',
                      style: styles.dangerButton,
                      disabled: removing !== '',
                      onClick: () => { if (typeof onRemove === 'function') onRemove(hash) }
                    }, busy ? '移除中' : '移除')
                  ),
                  h('div', { className: 'dsh-sql-access-meta' },
                    formatAddedAt(entry?.addedAt) + ' · ' + note + ' · ',
                    h('span', { className: 'dsh-sql-mono', title: hash }, shortHash(hash))
                  )
                )
              })
            ),
        access !== null && typeof access === 'object' && typeof access.accessFile === 'string'
          ? h('div', { style: { ...styles.footer, marginTop: '10px' }, title: access.accessFile }, '白名单文件：' + access.accessFile)
          : null
      )
    }

    /** Whole settings section. */
    function Page() {
      const [state, setState] = useState(null) // { access, settings }
      const [draft, setDraft] = useState({})
      const [loading, setLoading] = useState(true)
      const [loadError, setLoadError] = useState('')
      const [saving, setSaving] = useState(false)
      const [settingsNotice, setSettingsNotice] = useState('')
      const [settingsError, setSettingsError] = useState('')
      const [removing, setRemoving] = useState('')
      const [accessNotice, setAccessNotice] = useState('')
      const [accessError, setAccessError] = useState('')
      const [tab, setTab] = useState('general')
      const alive = useRef(true)

      /** Re-read the whitelist only (used after a successful delete). */
      const loadAccess = () => fetch(API + '/access', { cache: 'no-store' })
        .then(readJson)
        .then((payload) => {
          if (!alive.current) return
          setState((current) => current === null ? current : { ...current, access: payload })
        })

      /** Re-read both panels. */
      const load = () => {
        setLoading(true)
        setLoadError('')
        setSettingsNotice('')
        setSettingsError('')
        setAccessNotice('')
        setAccessError('')
        return Promise.all([
          fetch(API + '/access', { cache: 'no-store' }).then(readJson),
          fetch(API + '/settings', { cache: 'no-store' }).then(readJson)
        ]).then(([accessPayload, settingsPayload]) => {
          if (!alive.current) return
          setState({ access: accessPayload, settings: settingsPayload.settings })
          setDraft(draftFromSettings(settingsPayload.settings))
        }).catch((cause) => {
          if (alive.current) setLoadError('读取失败：' + messageOf(cause))
        }).finally(() => {
          if (alive.current) setLoading(false)
        })
      }

      useEffect(() => {
        alive.current = true
        load()
        return () => { alive.current = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])

      const updateDraft = (key, value) => {
        setDraft((current) => ({ ...current, [key]: value }))
      }

      const saveSettings = () => {
        // Validate locally first so a typo does not need a round trip; the Host
        // validates again and rejects unknown keys.
        const patch = {}
        for (const field of SETTINGS_FIELDS) {
          if (field.kind === 'boolean') {
            patch[field.key] = draft[field.key] === true
            continue
          }
          const text = String(draft[field.key] === undefined ? '' : draft[field.key]).trim()
          const number = Number(text)
          if (text === '' || !Number.isSafeInteger(number) || number < field.min) {
            setSettingsNotice('')
            setSettingsError(field.label + ' 必须是不小于 ' + field.min + ' 的整数')
            return
          }
          patch[field.key] = number
        }
        setSaving(true)
        setSettingsNotice('')
        setSettingsError('')
        fetch(API + '/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch)
        })
          .then(readJson)
          .then((payload) => {
            if (!alive.current) return
            setState((current) => current === null ? current : { ...current, settings: payload.settings })
            setDraft(draftFromSettings(payload.settings))
            setSettingsNotice('参数已保存，立即生效。')
          })
          .catch((cause) => {
            if (alive.current) setSettingsError('保存失败：' + messageOf(cause))
          })
          .finally(() => {
            if (alive.current) setSaving(false)
          })
      }

      const removeEntry = (hash) => {
        if (typeof hash !== 'string' || hash === '') return
        setRemoving(hash)
        setAccessNotice('')
        setAccessError('')
        fetch(API + '/access/forget', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hash })
        })
          .then(readJson)
          .then((payload) => {
            if (!alive.current) return
            setAccessNotice(payload.removed === true ? '已移除该白名单条目。' : '该条目已不存在。')
            return loadAccess()
          })
          .catch((cause) => {
            if (alive.current) setAccessError('移除失败：' + messageOf(cause))
          })
          .finally(() => {
            if (alive.current) setRemoving('')
          })
      }

      const access = state === null ? null : state.access
      const accessLoading = loading === true
      const fallback = (loadingText) => h('div', { style: styles.card },
        h('div', { style: styles.empty },
          loadError !== ''
            ? '读取失败，请点击「刷新」重试。'
            : accessLoading ? loadingText : '暂无数据'))
      const loadFailure = loadError === '' ? null : h('div', { style: styles.inlineError }, loadError)

      const generalPanel = state === null
        ? fallback('正在读取运行参数…')
        : h(SettingsPanel, {
          draft,
          loading: accessLoading,
          saving,
          notice: settingsNotice,
          error: settingsError,
          onDraft: updateDraft,
          onSave: saveSettings,
          onRefresh: load
        })

      const whitelistPanel = state === null
        ? fallback('正在读取白名单…')
        : h(AccessPanel, {
          access,
          loading: accessLoading,
          removing,
          notice: accessNotice,
          error: accessError,
          onRemove: removeEntry,
          onRefresh: load
        })

      return h('div', { style: styles.page },
        h('div', { style: styles.titleRow },
          h('span', { style: styles.mark }, h(SqlAccessIcon, { size: 18 })),
          h('h3', { style: styles.heading }, SECTION_LABEL)
        ),
        h('p', { style: styles.intro },
          '审批通过的连接把身份 hash 持久化到白名单后，下次打开同一连接会跳过审批卡片。'
          + '「常规」调整插件的运行参数，「白名单」查看和移除已授权连接；保存后立即生效。'),
        h(TabBar, { tab, onChange: setTab }),
        loadFailure,
        tab === 'whitelist' ? whitelistPanel : generalPanel
      )
    }

    /* ------------------------------------------------------------------ */
    /* Error boundary                                                      */
    /* ------------------------------------------------------------------ */

    /** Settings error boundary: a render failure must show its stack, not a blank panel. */
    const BoundaryBase = typeof React.Component === 'function' ? React.Component : class { constructor(props) { this.props = props } }

    class SettingsErrorBoundary extends BoundaryBase {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        try {
          window.__DSH_SQL_LAST_ERROR__ = String(error !== null && error !== undefined && error.stack ? error.stack : error)
        } catch {
          // No window: the visible stack is the fallback.
        }
      }

      render() {
        const failure = this.state !== null ? this.state.error : null
        if (failure !== null && failure !== undefined) {
          const text = String(failure.stack ? failure.stack : failure)
          return h('div', {
            style: { ...styles.inlineError, whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }
          }, text)
        }
        return this.props.children
      }
    }

    /* ------------------------------------------------------------------ */
    /* ToolViews (tool.call.toolview keyed slot)                           */
    /* ------------------------------------------------------------------ */

    /** Chinese ToolView strings. Settings labels stay in their own constants. */
    const TOOLVIEW_ZH = {
      'tv.title.sql_lifespan_control': 'SQL 连接',
      'tv.title.sql_access': 'SQL 白名单',
      'tv.title.sql_status': 'SQL 状态',
      'tv.title.sql_query': 'SQL 查询',
      'tv.title.sql_exec': 'SQL 执行',
      'tv.title.sql_schema': '表结构',
      'tv.title.sql_admin': 'SQL 维护',
      'tv.title.sql_script': 'SQL 脚本',
      'tv.title.sql_trigger': '触发器',
      'tv.title.sql_activity': '会话活动',
      'tv.title.sql_transaction': 'SQL 事务',
      'tv.title.sql_table': '表操作',
      'tv.title.sql_routine': 'SQL 例程',
      'tv.input': '输入',
      'tv.sql': 'SQL',
      'tv.output': '输出',
      'tv.preparing': '准备中…',
      'tv.inspect': '检查',
      'tv.allTables': '全部表',
      'tv.more': '…还有 {count} 个字符未显示',
      'tv.statusPreparing': '准备中',
      'tv.statusRunning': '运行中',
      'tv.statusError': '失败',
      'tv.statusStopped': '已停止'
    }

    /** English ToolView strings. */
    const TOOLVIEW_EN = {
      'tv.title.sql_lifespan_control': 'SQL Connection',
      'tv.title.sql_access': 'SQL Whitelist',
      'tv.title.sql_status': 'SQL Status',
      'tv.title.sql_query': 'SQL Query',
      'tv.title.sql_exec': 'SQL Exec',
      'tv.title.sql_schema': 'Schema',
      'tv.title.sql_admin': 'SQL Admin',
      'tv.title.sql_script': 'SQL Script',
      'tv.title.sql_trigger': 'Triggers',
      'tv.title.sql_activity': 'Server Sessions',
      'tv.title.sql_transaction': 'SQL Transaction',
      'tv.title.sql_table': 'Table DDL',
      'tv.title.sql_routine': 'SQL Routine',
      'tv.input': 'Input',
      'tv.sql': 'SQL',
      'tv.output': 'Output',
      'tv.preparing': 'Preparing…',
      'tv.inspect': 'Inspect',
      'tv.allTables': 'all tables',
      'tv.more': '… {count} more characters not shown',
      'tv.statusPreparing': 'Preparing',
      'tv.statusRunning': 'Running',
      'tv.statusError': 'Failed',
      'tv.statusStopped': 'Stopped'
    }

    /** Translator used when the locale service is unavailable (or in tests). */
    function fallbackTv(key, params) {
      const value = TOOLVIEW_ZH[key] ?? key
      if (params === undefined || params === null) return value
      return value.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])))
    }

    const TOOLVIEW_MAX_PREVIEW = 24000

    /** Shorten a display value with an ellipsis; never returns non-strings. */
    function tvShort(value, max) {
      if (typeof value !== 'string') return ''
      const text = value.trim()
      if (max === undefined || text.length <= max) return text
      return text.slice(0, Math.max(1, max - 1)).trimEnd() + '…'
    }

    /** Join summary parts with a middle dot, dropping empty ones. */
    function tvJoin(parts) {
      return (Array.isArray(parts) ? parts : []).filter((part) => typeof part === 'string' && part.trim() !== '').join(' · ')
    }

    /** Collapse whitespace so a multi-line SQL statement fits one summary line. */
    function tvSnippet(value, max) {
      if (typeof value !== 'string') return ''
      return tvShort(value.replace(/\s+/g, ' '), max)
    }

    /** Result blocks are ToolResultNode ({ kind: 'tool-result' }), not a phase field. */
    function tvIsResult(block) {
      return !!block && (block.kind === 'tool-result' || block.phase === 'result')
    }

    /** Derive the visual state the same way the official rows do. */
    function tvState(block) {
      if (!block || typeof block !== 'object') return 'preparing'
      if (block.phase === 'preparing') return 'preparing'
      if (block.phase === 'start') return 'running'
      if (tvIsResult(block)) {
        if (block.error && block.error.code === 'interrupted') return 'stopped'
        const stopped = block.meta !== null && typeof block.meta === 'object' && !Array.isArray(block.meta) && block.meta.stopped === true
        return block.isError === true || stopped ? 'error' : 'ok'
      }
      return 'preparing'
    }

    /** Raw JSON arguments text at the current stage (start or settled result). */
    function tvRawArgs(block) {
      if (!block || typeof block !== 'object') return null
      if (block.phase === 'start' && typeof block.argsRaw === 'string') return block.argsRaw
      if (tvIsResult(block)) {
        if (block.call && typeof block.call.argsRaw === 'string') return block.call.argsRaw
      }
      return null
    }

    /** Parse the arguments object, falling back to the PartialArguments facade. */
    function tvArgs(block) {
      const raw = tvRawArgs(block)
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
        } catch {
          // Fall through to the facade.
        }
      }
      const args = block && (block.args || (block.call ? block.call.args : undefined))
      if (args && typeof args.keys === 'function') {
        try {
          const value = {}
          for (const key of args.keys()) {
            const field = args.value(key)
            if (field !== undefined) value[key] = field
          }
          return value
        } catch {
          return {}
        }
      }
      return {}
    }

    /** Text content of a settled tool result, or null. */
    function tvRawOutput(block) {
      if (!tvIsResult(block)) return null
      const content = block.content
      if (typeof content === 'string') return content.length > 0 ? content : null
      if (!Array.isArray(content)) return null
      const pieces = []
      for (const part of content) {
        if (typeof part === 'string') pieces.push(part)
        else if (part && typeof part === 'object') {
          if (part.type === 'text' && typeof part.text === 'string') pieces.push(part.text)
          else if (part.type === 'image') pieces.push('[image]')
          else if (part.type !== 'text' && typeof part.text === 'string') pieces.push(part.text)
        }
      }
      const text = pieces.join('\n')
      return text.length > 0 ? text : null
    }

    /** First non-empty line, shortened for an error summary. */
    function tvFirstLine(text) {
      if (typeof text !== 'string') return ''
      const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== '')
      return line ? tvShort(line, 120) : ''
    }

    /** Pretty-print a JSON text; non-JSON text is returned unchanged. */
    function tvPretty(raw) {
      if (typeof raw !== 'string') return ''
      try {
        const parsed = JSON.parse(raw)
        const pretty = JSON.stringify(parsed, null, 2)
        return typeof pretty === 'string' ? pretty : raw
      } catch {
        return raw
      }
    }

    /** Text shown for the input section of SQL-bearing tools. */
    function tvSqlInput(args) {
      let text = typeof args.sql === 'string' ? args.sql.trim() : ''
      if (args.params !== undefined && args.params !== null) {
        let params
        try {
          params = JSON.stringify(args.params)
        } catch {
          params = String(args.params)
        }
        text += '\n\n-- params: ' + params
      }
      return text
    }

    /**
     * Human-readable result text: drop the trailing echoed reason, then pretty
     * print any JSON array/object lines (rows, schema objects, status payloads)
     * so a result is readable without opening the raw trajectory.
     */
    function tvFormatOutput(raw) {
      if (typeof raw !== 'string') return ''
      const body = raw.replace(/\nreason: [\s\S]*$/, '')
      const lines = body.split(/\r?\n/)
      const out = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length > 1 && ((trimmed.startsWith('[{') && trimmed.endsWith('}]')) || (trimmed.startsWith('{') && trimmed.endsWith('}')) || trimmed === '[]')) {
          try {
            out.push(JSON.stringify(JSON.parse(trimmed), null, 2))
            continue
          } catch {
            // Not JSON after all: keep the original line.
          }
        }
        out.push(line)
      }
      return out.join('\n')
    }

    /** Cap a preview and tell the reader how much was omitted. */
    function tvCap(text, t) {
      if (typeof text !== 'string') return null
      if (text.length <= TOOLVIEW_MAX_PREVIEW) return text
      return text.slice(0, TOOLVIEW_MAX_PREVIEW) + '\n' + t('tv.more', { count: text.length - TOOLVIEW_MAX_PREVIEW })
    }

    /** Per-tool title/icon and the one-line context summary. */
    const TOOLVIEW_SPECS = {
      sql_lifespan_control: {
        icon: 'IconDataOutlineRegular',
        summary(args, block) {
          const op = typeof args.op === 'string' ? args.op.trim() : ''
          const parts = [op]
          if (op === 'open' || op === 'create') {
            parts.push(typeof args.driver === 'string' ? args.driver : '')
            parts.push(tvShort(String(args.file ?? args.baseUrl ?? args.database ?? ''), 54))
            const out = tvRawOutput(block)
            const match = typeof out === 'string' ? /\bas (sql-\d+)\b/.exec(out) : null
            if (match) parts.push('→ ' + match[1])
          } else if (op === 'close') {
            parts.push(typeof args.id === 'string' ? args.id : '')
          }
          return tvJoin(parts)
        }
      },
      sql_access: {
        icon: 'IconShieldOutlineRegular',
        summary(args) {
          return tvJoin([
            typeof args.op === 'string' ? args.op : '',
            typeof args.instance === 'string' ? args.instance : '',
            typeof args.hash === 'string' ? tvShort(args.hash, 12) : ''
          ])
        }
      },
      sql_status: {
        icon: 'IconGaugeOutlineRegular',
        summary(_args, block) {
          return tvShort(tvFirstLine(tvRawOutput(block)), 96)
        }
      },
      sql_query: {
        icon: 'IconSearchOutlineRegular',
        sql: true,
        summary(args) {
          return tvJoin([tvShort(String(args.instance ?? ''), 24), tvSnippet(args.sql, 110)])
        }
      },
      sql_exec: {
        icon: 'IconPlayOutlineRegular',
        sql: true,
        summary(args) {
          return tvJoin([tvShort(String(args.instance ?? ''), 24), tvSnippet(args.sql, 110)])
        }
      },
      sql_schema: {
        icon: 'IconDataOutlineRegular',
        summary(args, _block, t) {
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            typeof args.table === 'string' && args.table.trim() !== '' ? tvShort(args.table, 48) : t('tv.allTables')
          ])
        }
      },
      sql_admin: {
        icon: 'IconSlidersTwoOutlineRegular',
        summary(args) {
          return tvJoin([tvShort(String(args.instance ?? ''), 24), typeof args.op === 'string' ? args.op : '', tvShort(String(args.table ?? ''), 40)])
        }
      },
      sql_script: {
        icon: 'IconDownloadOutlineRegular',
        summary(args) {
          const file = tvShort(String(args.file ?? ''), 44)
          const target = typeof args.table === 'string' && args.table !== '' ? '→ ' + args.table : ''
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            typeof args.op === 'string' ? args.op : '',
            [file, target].filter(Boolean).join(' '),
            typeof args.include === 'string' ? '(' + args.include + ')' : ''
          ])
        }
      },
      sql_trigger: {
        icon: 'IconAlarmClockOutlineRegular',
        summary(args) {
          const op = typeof args.op === 'string' ? args.op : ''
          if (op === 'raw') return tvJoin([tvShort(String(args.instance ?? ''), 24), 'raw', tvSnippet(args.sql, 100)])
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            op,
            typeof args.name === 'string' ? args.name : '',
            typeof args.table === 'string' && args.table !== args.name ? 'on ' + args.table : ''
          ])
        }
      },
      sql_activity: {
        icon: 'IconClockOutlineRegular',
        summary(args) {
          const op = typeof args.op === 'string' ? args.op : ''
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            op,
            op === 'kill' && (typeof args.id === 'number' || typeof args.id === 'string') ? '#' + args.id : '',
            args.terminate === true ? 'terminate' : ''
          ])
        }
      },
      sql_transaction: {
        icon: 'IconBranchOutlineRegular',
        summary(args) {
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            typeof args.op === 'string' ? args.op : '',
            typeof args.name === 'string' ? args.name : ''
          ])
        }
      },
      sql_table: {
        icon: 'IconFlatListOutlineRegular',
        summary(args) {
          const op = typeof args.op === 'string' ? args.op : ''
          if (op === 'raw') return tvJoin([tvShort(String(args.instance ?? ''), 24), 'raw', tvSnippet(args.sql, 100)])
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            op,
            typeof args.name === 'string' ? args.name : '',
            typeof args.table === 'string' && args.table !== args.name ? 'on ' + args.table : ''
          ])
        }
      },
      sql_routine: {
        icon: 'IconSkillOutlineRegular',
        summary(args) {
          const op = typeof args.op === 'string' ? args.op : ''
          if (op === 'raw') return tvJoin([tvShort(String(args.instance ?? ''), 24), 'raw', tvSnippet(args.sql, 100)])
          return tvJoin([
            tvShort(String(args.instance ?? ''), 24),
            op,
            typeof args.name === 'string' ? args.name : '',
            typeof args.arguments === 'string' && args.arguments.trim() !== '' ? '(' + tvShort(args.arguments, 36) + ')' : ''
          ])
        }
      }
    }

    const TOOLVIEW_NAMES = Object.keys(TOOLVIEW_SPECS)
    for (const toolName of TOOLVIEW_NAMES) TOOLVIEW_SPECS[toolName].name = toolName

    /** Pure render model for one SQL ToolView; React below only maps it to elements. */
    function sqlToolviewModel(block, spec, t) {
      const tr = typeof t === 'function' ? t : fallbackTv
      const state = tvState(block)
      const args = tvArgs(block)
      const rawArgs = tvRawArgs(block)
      const rawOutput = tvRawOutput(block)
      const name = (spec && spec.name) || (block && block.name) || ''
      const title = tr('tv.title.' + name)
      let summary = ''
      try {
        summary = spec && typeof spec.summary === 'function' ? spec.summary(args, block, tr) || '' : ''
      } catch {
        summary = ''
      }
      // The transcript row shows the caller's operation description (the
      // required `description` argument), not the statement or operation
      // payload; SQL and args stay in the expanded input section. Calls
      // without a description (older history or partial args) keep the
      // contextual fallback below.
      const described = typeof args.description === 'string' ? args.description.replace(/\s+/g, ' ').trim() : ''
      const errorSummary = state === 'error' ? tvFirstLine(rawOutput) : ''
      let summaryText = described !== '' ? described : errorSummary || tvShort(String(summary).trim(), 180)
      if (summaryText === '') summaryText = state === 'preparing' ? tr('tv.preparing') : title

      let inputText = null
      let inputLabelKey = 'tv.input'
      if (typeof args.sql === 'string' && (spec.sql === true || args.op === 'raw')) {
        inputText = tvSqlInput(args)
        inputLabelKey = 'tv.sql'
      } else if (rawArgs !== null) {
        inputText = tvPretty(rawArgs)
      }
      const outputText = rawOutput === null ? null : tvFormatOutput(rawOutput)
      const statusKey = state === 'preparing' ? 'tv.statusPreparing'
        : state === 'running' ? 'tv.statusRunning'
          : state === 'error' ? 'tv.statusError'
            : state === 'stopped' ? 'tv.statusStopped'
              : null
      return {
        state,
        title,
        titleKey: 'tv.title.' + name,
        running: state === 'preparing' || state === 'running',
        summaryText,
        expandable: state !== 'preparing' && (inputText !== null || outputText !== null),
        inputLabelKey,
        inputText: inputText === null ? null : tvCap(inputText, tr),
        outputText: outputText === null ? null : tvCap(outputText, tr),
        statusKey
      }
    }

    const TOOLVIEW_CSS = [
      '.sql-tv-root{display:flex;flex-direction:column;min-width:0}',
      '.sql-tv-title{font-weight:400}',
      '.sql-tv-sep{flex:none;width:2px;height:2px;border-radius:1px;margin:0 8px;background:var(--dsw-alias-label-caption)}',
      '.sql-tv-summary{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}',
      '.sql-tv-error{color:var(--dsw-alias-state-error-primary)}',
      '.sql-tv-stopped{color:var(--dsw-alias-state-warn-label)}',
      '.sql-tv-body{display:flex;flex-direction:column}',
      '.sql-tv-io{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:14px;margin:4px 0 4px 4px;border:0.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small)}',
      '.sql-tv-section{display:grid;grid-column:1 / -1;grid-template-columns:subgrid;align-items:baseline;padding:12px 16px;max-height:220px;overflow-y:auto}',
      '.sql-tv-section::-webkit-scrollbar-thumb{border:2px solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-sm)}',
      '.sql-tv-section::-webkit-scrollbar-track{margin:6px 0}',
      '.sql-tv-label{position:sticky;top:0;align-self:start;color:var(--dsw-alias-label-caption)}',
      '.sql-tv-divider{grid-column:1 / -1;height:0.5px;background:var(--dsw-alias-border-l2)}',
      '.sql-tv-text{min-width:0;white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-secondary)}',
      '.sql-tv-text[data-error]{color:var(--dsw-alias-state-error-primary)}',
      '.sql-tv-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}'
    ].join('\n')

    /** Inject the ToolView stylesheet once; no-op outside a browser. */
    function installToolviewStyles() {
      if (typeof document === 'undefined' || document.head === undefined) return undefined
      let element = document.getElementById('dsh-sql-toolview-style')
      if (element === null) {
        element = document.createElement('style')
        element.id = 'dsh-sql-toolview-style'
        document.head.appendChild(element)
      }
      element.textContent = TOOLVIEW_CSS
      return () => {
        if (element && element.parentNode) element.parentNode.removeChild(element)
      }
    }

    /** Keyed SQL ToolView: official disclosure row + our input/output card. */
    function SqlToolView(props) {
      const disclosure = typeof props.useDisclosure === 'function' ? props.useDisclosure() : { expanded: false, toggle() {} }
      const spec = props.spec || {}
      const t = typeof props.t === 'function' ? props.t : fallbackTv
      const block = props.block
      const model = sqlToolviewModel(block, spec, t)
      const open = Boolean(disclosure && disclosure.expanded) && model.expandable
      const Icon = Primitives[spec.icon]
      const icon = primitiveComponent(Icon) ? h(Icon, { size: 14 }) : null
      const DisclosureRow = Primitives.DisclosureRow
      const InspectButton = Primitives.InspectButton
      const statusText = model.statusKey !== null ? t(model.statusKey) : null
      const stateClass = model.state === 'error' ? ' sql-tv-error' : model.state === 'stopped' ? ' sql-tv-stopped' : ''
      const collapsedContent = model.summaryText !== ''
        ? h(
          React.Fragment,
          null,
          h('span', { className: 'sql-tv-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
          h('span', { className: 'sql-tv-summary' + stateClass }, model.summaryText)
        )
        : null

      if (!primitiveComponent(DisclosureRow)) {
        return h(
          'div',
          { className: 'sql-tv-root', 'data-tool': props.toolName, 'data-state': model.state },
          h('span', { className: 'sql-tv-title' }, model.title),
          model.summaryText !== '' ? h('span', { className: 'sql-tv-summary' }, ' · ' + model.summaryText) : null
        )
      }

      let expandedContent = null
      if (open) {
        const sections = []
        if (model.inputText !== null) {
          sections.push(h(
            'div',
            { key: 'input', className: 'sql-tv-section' },
            h('span', { className: 'sql-tv-label' }, t(model.inputLabelKey)),
            h('span', { className: 'sql-tv-text' }, model.inputText)
          ))
        }
        if (model.inputText !== null && model.outputText !== null) {
          sections.push(h('span', { key: 'divider', className: 'sql-tv-divider', 'aria-hidden': true }))
        }
        if (model.outputText !== null) {
          sections.push(h(
            'div',
            { key: 'output', className: 'sql-tv-section' },
            h('span', { className: 'sql-tv-label' }, t('tv.output')),
            h('span', { className: 'sql-tv-text', 'data-error': model.state === 'error' || undefined }, model.outputText)
          ))
        }
        expandedContent = h(
          'div',
          { className: 'sql-tv-body' },
          h('div', { className: 'sql-tv-io' }, sections),
          typeof props.inspect === 'function' && primitiveComponent(InspectButton)
            ? h(InspectButton, { label: t('tv.inspect'), onClick: props.inspect })
            : null
        )
      }

      return h(
        'div',
        {
          className: 'sql-tv-root',
          'data-inspect-scope': true,
          'data-tool': props.toolName,
          'data-state': model.state
        },
        statusText !== null ? h('span', { className: 'sql-tv-visually-hidden' }, statusText) : null,
        h(
          DisclosureRow,
          {
            rowClassName: 'sql-tv-row',
            leadingClassName: 'sql-tv-leading',
            titleClassName: 'sql-tv-title',
            icon,
            title: model.title,
            running: model.running,
            open,
            expandable: model.expandable,
            expandOnRowClick: true,
            keepContentWhenOpen: true,
            onToggle: disclosure.toggle,
            collapsedContent
          },
          expandedContent
        )
      )
    }

    return {
      inject: ['slots'],
      __sqlToolviewTest: {
        TOOLVIEW_NAMES,
        TOOLVIEW_SPECS,
        TOOLVIEW_ZH,
        TOOLVIEW_EN,
        TOOLVIEW_CSS,
        TOOLVIEW_MAX_PREVIEW,
        sqlToolviewModel,
        tvState,
        tvArgs,
        tvRawArgs,
        tvRawOutput,
        tvFormatOutput,
        tvPretty,
        tvShort,
        tvSnippet,
        tvSqlInput,
        tvJoin,
        tvFirstLine,
        fallbackTv,
        primitiveComponent,
        SqlToolView
      },
      apply(ctx) {
        installStyles()
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => installToolviewStyles(), 'dsh-sql: toolview styles')
        } else {
          installToolviewStyles()
        }
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
        if (locale !== undefined && typeof locale.register === 'function') {
          const register = (id, dict) => {
            const applyLocale = () => locale.register('dsh-sql', id, dict)
            if (typeof ctx.effect === 'function') ctx.effect(applyLocale, 'dsh-sql: locale ' + id)
            else applyLocale()
          }
          register('zh', { ...TOOLVIEW_ZH })
          register('zh-CN', { ...TOOLVIEW_ZH })
          register('en', { ...TOOLVIEW_EN })
          register('en-US', { ...TOOLVIEW_EN })
        }
        const t = locale !== undefined && typeof locale.bind === 'function' ? locale.bind('dsh-sql') : fallbackTv

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => SECTION_LABEL
        }, () => h(SettingsErrorBoundary, null, h(Page))))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: SECTION_ID,
          order: SECTION_ORDER,
          label: () => SECTION_LABEL
        }, SqlAccessIcon))

        // One keyed ToolView per Host tool. These are our own keys (none is a
        // built-in), so the default priority registers beside the generic row.
        ctx.slots.inject('tool.call.toolview', () => {
          const undo = []
          for (const toolName of TOOLVIEW_NAMES) {
            const spec = TOOLVIEW_SPECS[toolName]
            undo.push(ctx.slots.register({
              name: 'tool.call.toolview',
              key: toolName
            }, (props) => h(SqlToolView, { ...props, spec, t })))
          }
          return () => {
            for (const handle of undo) {
              if (typeof handle === 'function') handle()
              else if (handle && typeof handle.dispose === 'function') handle.dispose()
            }
          }
        })

        // Test seam: pure renderers and formatters, so a Node test can render
        // the page with a hook stub and check both tabs without a browser.
        // Never used by the plugin itself.
        try {
          window.__DSH_SQL_ACCESS_TEST__ = {
            Page,
            TabBar,
            SettingsPanel,
            AccessPanel,
            draftFromSettings,
            shortHash,
            formatAddedAt,
            SETTINGS_FIELDS,
            TABS,
            SECTION_LABEL
          }
        } catch {
          // No window (unusual embedding): the seam is optional.
        }
        try {
          window.__DSH_SQL_TOOLVIEW_TEST__ = {
            TOOLVIEW_NAMES,
            TOOLVIEW_SPECS,
            TOOLVIEW_ZH,
            TOOLVIEW_EN,
            TOOLVIEW_CSS,
            TOOLVIEW_MAX_PREVIEW,
            sqlToolviewModel,
            tvState,
            tvArgs,
            tvRawArgs,
            tvRawOutput,
            tvFormatOutput,
            tvPretty,
            tvShort,
            tvSnippet,
            tvSqlInput,
            tvJoin,
            tvFirstLine,
            fallbackTv,
            primitiveComponent,
            SqlToolView
          }
        } catch {
          // No window: the seam is optional.
        }
      }
    }
  }
})
