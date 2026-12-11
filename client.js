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

    return {
      inject: ['slots'],
      apply(ctx) {
        installStyles()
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
      }
    }
  }
})
