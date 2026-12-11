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
      settingsGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px 14px' },
      field: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
      fieldLabel: { fontSize: '12px', color: palette.text, fontWeight: 500 },
      fieldHint: { fontSize: '11px', lineHeight: 1.45, color: palette.secondary, overflowWrap: 'anywhere' },
      input: {
        boxSizing: 'border-box', width: '100%', minWidth: 0,
        font: 'inherit', fontSize: '12px', padding: '3px 7px',
        color: palette.text, background: palette.surface,
        border: '1px solid ' + palette.border, borderRadius: '6px'
      },
      checkField: { display: 'flex', alignItems: 'flex-start', gap: '7px', minWidth: 0 },
      checkBox: { marginTop: '2px', flex: 'none', accentColor: 'var(--dsw-alias-state-business-primary)' },
      checkText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      saveRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', marginTop: '12px' },
      inlineNotice: { fontSize: '12px', lineHeight: 1.5, color: palette.success, overflowWrap: 'anywhere' },
      inlineError: { fontSize: '12px', lineHeight: 1.5, color: palette.error, overflowWrap: 'anywhere' },
      table: { display: 'flex', flexDirection: 'column', gap: '1px' },
      tableRow: {
        display: 'grid',
        gridTemplateColumns: '76px minmax(120px, 1.6fr) 142px minmax(100px, 1fr) 128px 72px',
        alignItems: 'center',
        gap: '8px',
        padding: '5px 4px',
        borderBottom: '1px solid ' + palette.border
      },
      headerCell: { fontSize: '11.5px', color: palette.secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      cell: { fontSize: '12.5px', color: palette.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      mutedCell: { fontSize: '12px', color: palette.secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      monoCell: {
        fontSize: '12px', color: palette.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
      },
      badge: {
        display: 'inline-block', padding: '0 5px', border: '1px solid ' + palette.border,
        borderRadius: '5px', fontSize: '11px', color: palette.secondary
      },
      empty: { padding: '22px 12px', textAlign: 'center', fontSize: '12.5px', lineHeight: 1.6, color: palette.secondary },
      footer: { fontSize: '11.5px', lineHeight: 1.6, color: palette.tertiary, overflowWrap: 'anywhere' }
    }

    /* ------------------------------------------------------------------ */
    /* Icons                                                               */
    /* ------------------------------------------------------------------ */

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

    /**
     * The runtime-settings panel.
     *
     * @param {object} props - draft, callbacks and status text.
     * @returns {object} React element.
     */
    function SettingsPanel(props) {
      const { draft, loading, saving, notice, error, onDraft, onSave, onRefresh } = props
      return h('div', { style: styles.card },
        h('div', { style: styles.cardHead },
          h('h4', { style: styles.cardTitle }, '运行参数'),
          h('span', { style: styles.hint }, '覆盖 bundle 配置里的默认值，保存后立即生效')
        ),
        h('p', { style: { ...styles.hint, marginBottom: '10px' } },
          '改完点击「保存参数」；运行中的插件会用新的上限，无需重启。'),
        h('div', { style: styles.settingsGrid },
          SETTINGS_FIELDS.map((field) => field.kind === 'boolean'
            ? h('label', { key: field.key, style: styles.checkField },
              h('input', {
                type: 'checkbox',
                checked: draft[field.key] === true,
                onChange: (event) => { if (typeof onDraft === 'function') onDraft(field.key, event.target.checked) },
                style: styles.checkBox
              }),
              h('span', { style: styles.checkText },
                h('span', { style: styles.fieldLabel }, field.label),
                h('span', { style: styles.fieldHint }, field.hint)
              )
            )
            : h('label', { key: field.key, style: styles.field },
              h('span', { style: styles.fieldLabel }, field.label),
              h('input', {
                type: 'number',
                min: field.min,
                step: 1,
                value: draft[field.key] === undefined ? '' : draft[field.key],
                onChange: (event) => { if (typeof onDraft === 'function') onDraft(field.key, event.target.value) },
                style: styles.input,
                'aria-label': field.label
              }),
              h('span', { style: styles.fieldHint }, field.hint)
            )
          )
        ),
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
      return h('div', { style: styles.card },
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
            : h('div', { style: styles.table },
              h('div', { style: { ...styles.tableRow, borderBottom: '1px solid ' + palette.strongBorder } },
                h('span', { style: styles.headerCell }, '驱动'),
                h('span', { style: styles.headerCell }, '目标'),
                h('span', { style: styles.headerCell }, '添加时间'),
                h('span', { style: styles.headerCell }, '备注'),
                h('span', { style: styles.headerCell }, 'Hash'),
                h('span', { style: styles.headerCell }, '操作')
              ),
              entries.map((entry) => {
                const hash = typeof entry?.hash === 'string' ? entry.hash : ''
                const busy = removing !== '' && removing === hash
                return h('div', { key: hash !== '' ? hash : JSON.stringify(entry), style: styles.tableRow },
                  h('span', { style: styles.cell, title: String(entry?.driver ?? '') },
                    h('span', { style: styles.badge }, String(entry?.driver ?? '—'))),
                  h('span', { style: styles.cell, title: String(entry?.target ?? '') }, String(entry?.target ?? '—')),
                  h('span', { style: styles.mutedCell }, formatAddedAt(entry?.addedAt)),
                  h('span', { style: styles.mutedCell, title: String(entry?.note ?? '') },
                    entry?.note === undefined || entry?.note === null || String(entry.note) === ''
                      ? '—'
                      : String(entry.note)),
                  h('span', { style: styles.monoCell, title: hash }, shortHash(hash)),
                  h('span', null,
                    h('button', {
                      type: 'button',
                      style: styles.dangerButton,
                      disabled: removing !== '',
                      onClick: () => { if (typeof onRemove === 'function') onRemove(hash) }
                    }, busy ? '移除中…' : '移除'))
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
