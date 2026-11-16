/**
 * Browser half of dsh-auto-archive-echo.
 *
 * The host half declares a volatile `Config` schema, so the settings service already knows how to
 * read and write every field. This bundle only draws the widgets: it talks to the host through
 * `ctx.configForms`, the client-side controller for one configuration namespace, which owns the
 * revision bookkeeping and conflict recovery. Nothing here re-implements validation.
 *
 * Edits are staged locally and written as one batch on "Save", so a half-typed threshold never
 * reaches the host. The "Scan now" button reaches the host through the fenced route the host half
 * registers at /auto-archive-echo/api/run.
 *
 * Loaded by the DSH client module loader, so the file is a pre-wrapped CommonJS factory instead of
 * a bare ES module.
 */
window.__ModuleLoader__.load({
  id: 'dsh-auto-archive-echo',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    /** Configuration namespace: the cordis entry id this plugin is mounted under. */
    const NAMESPACE = 'dsh-auto-archive-echo'
    /** Settings navigation row id, distinct from the namespace only to avoid surprising collisions. */
    const SECTION_ID = 'auto-archive-echo'
    /** Host route prefix registered by lib/index.js. */
    const API_BASE = '/auto-archive-echo/api'

    const FIELDS = [
      {
        key: 'enabled',
        type: 'boolean',
        zh: '启用自动归档',
        en: 'Enabled',
        hint: '关闭后不再按周期扫描；手动「立即扫描」仍然可用。已经归档的会话保持原状。',
      },
      {
        key: 'dryRun',
        type: 'boolean',
        zh: '仅预览（dry run）',
        en: 'Dry run',
        hint: '只在日志里列出将要归档的会话，不真正归档。',
      },
      {
        key: 'idleHours',
        type: 'number',
        min: 1,
        max: 8760,
        step: 1,
        zh: '闲置阈值（小时）',
        en: 'Idle hours',
        hint: '会话最后一次活动距今超过该值，才会被归档。',
      },
      {
        key: 'minSessionAgeHours',
        type: 'number',
        min: 0,
        max: 8760,
        step: 1,
        zh: '新会话保护期（小时）',
        en: 'Minimum session age',
        hint: '会话创建时间不足该值则跳过，防止刚建的会话被误归档。',
      },
      {
        key: 'checkIntervalMinutes',
        type: 'number',
        min: 1,
        max: 1440,
        step: 1,
        zh: '扫描周期（分钟）',
        en: 'Check interval',
        hint: '两轮扫描之间的间隔。改动从下一轮起生效，不会打断已排定的这一轮。',
      },
      {
        key: 'startupDelaySeconds',
        type: 'number',
        min: 0,
        max: 3600,
        step: 1,
        zh: '启动延迟（秒）',
        en: 'Startup delay',
        hint: 'DSH 启动后等多久做第一次扫描。',
      },
      {
        key: 'rearchiveCooldownHours',
        type: 'number',
        min: 0,
        max: 8760,
        step: 1,
        zh: '重复归档冷却（小时）',
        en: 'Re-archive cooldown',
        hint: '同一个会话被归档后，多久之内不再重复处理。',
      },
      {
        key: 'maxArchivesPerRun',
        type: 'number',
        min: 0,
        max: 10000,
        step: 1,
        zh: '单轮归档上限',
        en: 'Max per run',
        hint: '每轮最多归档多少个会话。0 表示不限制；先用「仅预览」确认清单再放开。',
      },
      {
        key: 'skipPinned',
        type: 'boolean',
        zh: '跳过置顶会话',
        en: 'Skip pinned sessions',
        hint: '置顶的会话永远不自动归档。',
      },
      {
        key: 'skipSubagentSessions',
        type: 'boolean',
        zh: '跳过子代理会话',
        en: 'Skip subagent sessions',
        hint: '由子代理产生的会话默认不参与自动归档。',
      },
      {
        key: 'excludeCwds',
        type: 'array',
        zh: '排除的工作目录',
        en: 'Excluded working directories',
        hint: '每行一个路径前缀，匹配到的工作区不会被归档。',
      },
      {
        key: 'logEachArchive',
        type: 'boolean',
        zh: '逐条记录归档日志',
        en: 'Log every archive',
        hint: '默认只在每轮结束时打印汇总。',
      },
    ]

    /**
     * Presentation order and grouping. Labels and bounds live in `FIELDS`; this only says which
     * fields a human should see first. Twelve flat inputs make the two that matter — the threshold
     * and the dry-run switch — indistinguishable from the eight that almost never change.
     */
    const GROUPS = [
      {
        id: 'basic',
        title: '基础',
        hint: '最常改的两项：多久算闲置、要不要真的动手。',
        keys: ['idleHours', 'dryRun', 'enabled'],
      },
      {
        id: 'safety',
        title: '安全边界',
        hint: '决定哪些会话永远不会被碰。数字调大更保守。',
        keys: ['minSessionAgeHours', 'rearchiveCooldownHours', 'maxArchivesPerRun', 'skipPinned', 'skipSubagentSessions', 'excludeCwds'],
      },
      {
        id: 'advanced',
        title: '高级',
        hint: '节流与日志。除非在排查问题，一般不用改。',
        keys: ['checkIntervalMinutes', 'startupDelaySeconds', 'logEachArchive'],
      },
    ]

    /**
     * Read the numeric bounds out of the host's schema, so `FIELDS` cannot drift from `Config`.
     *
     * The two already had drifted: `startupDelaySeconds` allowed 3600 here and 86400 there, and a
     * value entered in the page was accepted locally and only refused by the host on save. The
     * schema is authoritative — `FIELDS` keeps a copy purely as a fallback for a harness that
     * hands over no schema at all.
     *
     * @param {unknown} schema - `snapshot.schema`: a serialised schemastery tree (`{ uid, refs }`
     *   or `{ refs, dict }`) or an already-flattened object keyed by field name.
     * @returns {Record<string, { min?: number, max?: number, step?: number, type?: string }>}
     */
    function schemaBounds(schema) {
      const out = {}
      if (!schema || typeof schema !== 'object') return out

      const assign = (key, node) => {
        if (!node || typeof node !== 'object') return
        const meta = node.meta && typeof node.meta === 'object' ? node.meta : {}
        const entry = {}
        if (typeof meta.min === 'number') entry.min = meta.min
        if (typeof meta.max === 'number') entry.max = meta.max
        if (typeof meta.step === 'number') entry.step = meta.step
        if (typeof node.type === 'string') entry.type = node.type
        if (Object.keys(entry).length > 0) out[key] = entry
      }

      // Serialised schemastery. Two shapes are in circulation: `{ uid, refs }`, where the root
      // object ref (looked up by uid) carries the `dict` of field name → ref id, and the flatter
      // `{ refs, dict }`. Reading only the second shape meant every bound silently fell back to
      // the hard-coded copy — the exact drift this function exists to remove.
      const refs = schema.refs
      if (refs && typeof refs === 'object') {
        const root = schema.uid === undefined ? undefined : refs[String(schema.uid)]
        const dict = (root && typeof root === 'object' && root.dict) || schema.dict
        if (dict && typeof dict === 'object') {
          for (const key of Object.keys(dict)) assign(key, refs[String(dict[key])])
          return out
        }
      }

      for (const key of Object.keys(schema)) assign(key, schema[key])
      return out
    }

    /** Merge schema bounds over the copy embedded in `FIELDS`. */
    function withBounds(field, bounds) {
      const extra = bounds[field.key]
      if (!extra) return field
      const merged = { ...field }
      if (typeof extra.min === 'number') merged.min = extra.min
      if (typeof extra.max === 'number') merged.max = extra.max
      if (typeof extra.step === 'number') merged.step = extra.step
      return merged
    }

    const style = {
      wrap: {
        display: 'flex',
        flexDirection: 'column',
        gap: '18px',
        padding: '4px 0 12px',
        maxWidth: '680px',
      },
      bar: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px',
        position: 'sticky',
        top: 0,
        padding: '6px 0',
        background: 'inherit',
        zIndex: 1,
      },
      barSpacer: { flex: '1 1 auto' },
      status: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '8px',
        fontSize: '12px',
        opacity: 0.65,
      },
      badge: {
        padding: '1px 8px',
        borderRadius: '999px',
        border: '1px solid currentColor',
        fontSize: '11px',
        lineHeight: '18px',
      },
      button: {
        fontFamily: 'inherit',
        fontSize: '12.5px',
        padding: '5px 14px',
        borderRadius: '6px',
        cursor: 'pointer',
        border: '1px solid rgba(127,127,127,0.42)',
        background: 'transparent',
        color: 'inherit',
      },
      buttonPrimary: {
        fontFamily: 'inherit',
        fontSize: '12.5px',
        padding: '5px 14px',
        borderRadius: '6px',
        cursor: 'pointer',
        border: '1px solid transparent',
        background: 'rgba(64,132,255,0.95)',
        color: '#ffffff',
      },
      buttonDisabled: { opacity: 0.45, cursor: 'default' },
      preview: {
        display: 'flex',
        flexDirection: 'column',
        gap: '2px',
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid rgba(127,127,127,0.28)',
        background: 'rgba(127,127,127,0.06)',
      },
      previewTitle: { fontSize: '12.5px', fontWeight: 600, marginBottom: '4px' },
      previewRow: {
        display: 'grid',
        gridTemplateColumns: '62px 1fr 76px',
        gap: '10px',
        alignItems: 'baseline',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: '11.5px',
        lineHeight: '19px',
      },
      previewIdle: { opacity: 0.7, textAlign: 'right' },
      previewCwd: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 },
      previewId: { opacity: 0.55, textAlign: 'right' },
      field: { display: 'flex', flexDirection: 'column', gap: '5px' },
      label: { fontSize: '13px', fontWeight: 600 },
      hint: { fontSize: '12px', opacity: 0.6, lineHeight: '17px' },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        fontSize: '13px',
        fontFamily: 'inherit',
        color: 'inherit',
        background: 'transparent',
        border: '1px solid rgba(127,127,127,0.38)',
        borderRadius: '6px',
        padding: '6px 9px',
        outline: 'none',
      },
      inputDirty: { borderColor: 'rgba(64,132,255,0.85)' },
      inputInvalid: { borderColor: 'rgba(226,74,74,0.9)' },
      fieldError: { fontSize: '11.5px', color: '#e24a4a', lineHeight: '16px' },
      groupTitle: { fontSize: '12.5px', fontWeight: 700, opacity: 0.9, marginTop: '4px' },
      groupHint: { fontSize: '11.5px', opacity: 0.55, lineHeight: '16px', marginTop: '-6px' },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '9px' },
      error: {
        fontSize: '12px',
        color: '#e5484d',
        whiteSpace: 'pre-wrap',
        lineHeight: '18px',
      },
      ok: { fontSize: '12px', color: '#2f9e63', lineHeight: '18px' },
      notice: {
        fontSize: '12.5px',
        lineHeight: '19px',
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px dashed rgba(127,127,127,0.45)',
      },
      pre: {
        fontSize: '12px',
        lineHeight: '18px',
        whiteSpace: 'pre-wrap',
        margin: 0,
        padding: '10px 12px',
        borderRadius: '8px',
        border: '1px solid rgba(127,127,127,0.32)',
      },
      footer: { fontSize: '12px', opacity: 0.55, lineHeight: '18px' },
    }

    function text(field, value) {
      if (value === undefined || value === null) return ''
      if (Array.isArray(value)) return value.join('\n')
      return String(value)
    }

    function sameValue(a, b) {
      if (Array.isArray(a) || Array.isArray(b)) {
        const left = Array.isArray(a) ? a.join('\n') : text({}, a)
        const right = Array.isArray(b) ? b.join('\n') : text({}, b)
        return left === right
      }
      return a === b
    }

    function parseValue(field, raw) {
      if (field.type === 'number') {
        if (raw.trim() === '') return undefined
        const parsed = Number(raw)
        return Number.isNaN(parsed) ? undefined : parsed
      }
      if (field.type === 'array') {
        return raw
          .split(/[\n,]+/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      }
      return raw
    }

    /**
     * Why a typed number cannot be staged, or an empty string when it can.
     *
     * `<input type="number" min max>` is decoration: the browser happily reports an out-of-range
     * value through `value`, and nothing stops the user typing 99999 and pressing save. The host
     * then rejects the whole batch after the fact with a schema message, which reads like a bug
     * rather than like "that number is too big". Checking here keeps the complaint next to the
     * field that caused it.
     *
     * @param {object} field - resolved field descriptor, carrying the host's bounds.
     * @param {unknown} value - parsed value.
     * @returns {string} empty when acceptable.
     */
    function boundsProblem(field, value) {
      if (field.type !== 'number') return ''
      if (typeof value !== 'number' || !Number.isFinite(value)) return '需要一个数字'
      if (typeof field.min === 'number' && value < field.min) return '不能小于 ' + field.min
      if (typeof field.max === 'number' && value > field.max) return '不能大于 ' + field.max
      if (field.step === 1 && !Number.isInteger(value)) return '需要整数'
      return ''
    }

    /** Snapshot stand-in used when the harness exposes no configuration controller. */
    const OFFLINE_SNAPSHOT = Object.freeze({
      status: 'unavailable',
      value: null,
      base: null,
      user: null,
      revision: '',
      writable: false,
      error: null,
    })

    function useFormSnapshot(ctx) {
      // Read the controller at runtime rather than assuming it is always there: a host built
      // without the settings half must degrade this page into a readable notice instead of
      // crashing the slot entry and blanking the panel.
      const form = React.useMemo(() => {
        // The property read itself has to sit inside the guard — an undeclared cordis service
        // throws from the getter, so `ctx && ctx.configForms` outside a try block throws before
        // any null check can run.
        let forms = null
        try {
          forms = ctx ? ctx.configForms : null
        } catch {
          return null
        }
        if (!forms || typeof forms.get !== 'function') return null
        try {
          return forms.get(NAMESPACE) ?? null
        } catch {
          return null
        }
      }, [ctx])
      const subscribe = React.useCallback(
        (listener) => (form ? form.subscribe(listener) : () => {}),
        [form],
      )
      const read = React.useCallback(() => (form ? form.getSnapshot() : OFFLINE_SNAPSHOT), [form])
      const snapshot = React.useSyncExternalStore(subscribe, read, read)
      return [form, snapshot]
    }

    function NumberField(props) {
      const { field, current, dirty, onStage } = props
      const [local, setLocal] = React.useState(text(field, current))
      const [focused, setFocused] = React.useState(false)
      const [invalid, setInvalid] = React.useState('')
      React.useEffect(() => {
        if (!focused) setLocal(text(field, current))
      }, [field, current, focused])

      const commit = () => {
        setFocused(false)
        const parsed = parseValue(field, local)
        if (parsed === undefined) {
          setLocal(text(field, current))
          setInvalid('')
          return
        }
        const problem = boundsProblem(field, parsed)
        if (problem !== '') {
          // Keep what was typed. Reverting the box would hide which value was refused, and the
          // user would have to remember the number to correct it.
          setInvalid(problem)
          return
        }
        setInvalid('')
        onStage(parsed)
      }

      const border = invalid !== ''
        ? { ...style.input, ...style.inputInvalid }
        : dirty ? { ...style.input, ...style.inputDirty } : style.input

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('input', {
          type: 'number',
          style: border,
          value: local,
          min: field.min,
          max: field.max,
          step: field.step ?? 1,
          onChange: (event) => {
            setLocal(event.target.value)
            if (invalid !== '') setInvalid('')
          },
          onFocus: () => setFocused(true),
          onBlur: commit,
          onKeyDown: (event) => {
            if (event.key === 'Enter') event.currentTarget.blur()
          },
        }),
        invalid !== ''
          ? h('div', { style: style.fieldError }, invalid + '（允许范围 ' + range(field) + '）')
          : null,
      )
    }

    /** Human-readable allowed range for a numeric field. */
    function range(field) {
      if (typeof field.min === 'number' && typeof field.max === 'number') {
        return field.min + ' – ' + field.max
      }
      if (typeof field.min === 'number') return '≥ ' + field.min
      if (typeof field.max === 'number') return '≤ ' + field.max
      return '不限'
    }

    function ArrayField(props) {
      const { field, current, dirty, onStage } = props
      const [local, setLocal] = React.useState(text(field, current))
      const [focused, setFocused] = React.useState(false)
      React.useEffect(() => {
        if (!focused) setLocal(text(field, current))
      }, [field, current, focused])

      return h('textarea', {
        style: dirty
          ? { ...style.input, ...style.inputDirty, minHeight: '64px', resize: 'vertical' }
          : { ...style.input, minHeight: '64px', resize: 'vertical' },
        value: local,
        rows: 3,
        spellCheck: false,
        onChange: (event) => setLocal(event.target.value),
        onFocus: () => setFocused(true),
        onBlur: () => {
          setFocused(false)
          onStage(parseValue(field, local))
        },
      })
    }

    function Field(props) {
      const { field, current, dirty, onStage } = props
      let control
      let label

      if (field.type === 'boolean') {
        label = h(
          'label',
          { style: style.checkboxRow },
          h('input', {
            type: 'checkbox',
            checked: current === true,
            onChange: (event) => onStage(event.target.checked),
          }),
          h('span', { style: { fontSize: '12.5px', opacity: 0.7 } }, current === true ? '开启' : '关闭'),
        )
      } else if (field.type === 'array') {
        control = h(ArrayField, { field, current, dirty, onStage })
      } else {
        control = h(NumberField, { field, current, dirty, onStage })
      }

      return h(
        'div',
        { style: style.field },
        h('div', { style: style.label }, field.zh + ' · ' + field.en),
        label ?? control,
        field.hint ? h('div', { style: style.hint }, field.hint) : null,
      )
    }

    function describeRun(result) {
      if (result === null || result === undefined) {
        return '宿主还没准备好（sessionPersistence 或 workspaceRegistry 不可用），这次没有扫描。'
      }
      const skipped = result.skipped ?? {}
      const failed = result.failed ?? {}
      const overLimit = skipped.overLimit ?? 0
      const lines = [
        '扫描 ' + result.scanned + ' 个会话，可归档 ' + result.eligible + ' 个',
        result.dryRun
          ? '仅预览：本轮没有归档任何会话（每轮上限 ' + (result.limit ?? 0) + ' 个）。'
            + '想真归档就点「立即归档」，或者把「仅预览」关掉后保存。'
          : '已归档 ' + result.archived + ' 个会话'
            + (overLimit > 0 ? '，另有 ' + overLimit + ' 个受每轮上限限制，留给下一轮' : ''),
        '跳过：' + (Object.entries(skipped)
          .filter(([, count]) => count > 0)
          .map(([key, count]) => key + '=' + count)
          .join(', ') || '无'),
      ]
      const failedTotal = Object.values(failed).reduce((sum, count) => sum + count, 0)
      if (failedTotal > 0) {
        lines.push(
          '失败：' + Object.entries(failed)
            .map(([key, count]) => key + '=' + count)
            .join(', '),
        )
      }
      return lines.join('\n')
    }

    /** Shorten a workspace path for a narrow column. */
    function shortCwd(cwd) {
      if (typeof cwd !== 'string' || cwd === '') return '（未记录目录）'
      const normalised = cwd.replace(/[\\/]+$/, '')
      const tail = normalised.slice(-34)
      return (normalised.length > 34 ? '…' : '') + tail
    }

    /** Turn `session-<uuid>` into a short handle a human can scan. */
    function shortSession(id) {
      const raw = String(id)
      const uuid = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
      return uuid.slice(0, 8)
    }

    /**
     * The list of sessions the next pass would archive, oldest first.
     *
     * A bare count is what makes an archiving tool feel unsafe: the operator cannot tell a correct
     * threshold from a catastrophic one. Naming the sessions — and their working directory — lets
     * them spot a mistake before anything moves.
     */
    function PreviewList(props) {
      const items = props.items
      if (!Array.isArray(items) || items.length === 0) return null
      return h(
        'div',
        { style: style.preview },
        h(
          'div',
          { style: style.previewTitle },
          '即将处理的会话（前 ' + items.length + ' 个，按闲置时间从长到短）',
        ),
        ...items.map((item, index) => h(
          'div',
          { key: String(index), style: style.previewRow },
          h('span', { style: style.previewIdle }, String(item.idleHours) + ' h'),
          h('span', { style: style.previewCwd, title: item.cwd ?? '' }, shortCwd(item.cwd)),
          h('span', { style: style.previewId, title: String(item.id) }, shortSession(item.id)),
        )),
        h('div', { style: style.hint }, '这里只是清单，点「立即归档」才会真正执行；归档不删除任何文件。'),
      )
    }

    /** Shown when this build of the harness cannot hand the page a configuration controller. */
    function OfflineNotice() {
      return h(
        'div',
        { style: style.error },
        '这一版宿主没有提供 configForms 服务，页面无法读写配置。'
        + '可以直接编辑 profile 的 cordis.patch.yml，或升级 DeepSeek Harness 后再打开本页。',
      )
    }

    function Panel(props) {
      const ctx = props.ctx
      const [form, snapshot] = useFormSnapshot(ctx)
      const [draft, setDraft] = React.useState({})
      const [saveState, setSaveState] = React.useState('idle')
      const [saveError, setSaveError] = React.useState(null)
      const [scanState, setScanState] = React.useState('idle')
      const [scanReport, setScanReport] = React.useState(null)
      const [scanPreview, setScanPreview] = React.useState(null)
      const [diagnostics, setDiagnostics] = React.useState(null)
      // Whether the host half of this plugin actually served our route. The settings page and the
      // host plugin load independently, so a stale host build renders this page perfectly while
      // every button silently fails. Probing once on mount turns that into a visible banner.
      const [hostState, setHostState] = React.useState('probing')
      /** Last pass the host remembers, used to offer "undo" for exactly those sessions. */
      const [hostLast, setHostLast] = React.useState(null)
      const [undoState, setUndoState] = React.useState('idle')
      const [undoReport, setUndoReport] = React.useState(null)

      React.useEffect(() => {
        let cancelled = false
        fetch(API_BASE + '/last', { credentials: 'same-origin' })
          .then(async (response) => {
            const body = await response.text()
            if (cancelled) return
            let payload = null
            try {
              payload = JSON.parse(body)
            } catch {
              payload = null
            }
            setHostState(response.ok && body.trim() !== '' ? 'ready' : 'missing')
            if (payload && payload.lastRun) setHostLast(payload.lastRun)
          })
          .catch(() => {
            if (!cancelled) setHostState('missing')
          })
        return () => {
          cancelled = true
        }
      }, [])

      const value = snapshot.value

      const dirtyKeys = React.useMemo(() => {
        if (!value) return []
        return Object.keys(draft).filter((key) => !sameValue(draft[key], value[key]))
      }, [draft, value])

      const stage = React.useCallback((key, next) => {
        setSaveState('idle')
        setSaveError(null)
        setDraft((previous) => ({ ...previous, [key]: next }))
      }, [])

      const revert = React.useCallback(() => {
        setDraft({})
        setSaveError(null)
        setSaveState('idle')
      }, [])

      const save = React.useCallback(() => {
        if (dirtyKeys.length === 0 || !form) return
        const ops = dirtyKeys.map((key) => ({ op: 'set', path: [key], value: draft[key] }))
        setSaveState('saving')
        setSaveError(null)
        Promise.resolve(form.mutate(ops, snapshot.revision))
          .then((accepted) => {
            if (accepted === false) {
              setSaveState('error')
              setSaveError('宿主拒绝了这次写入，可以直接重试；多半是配置刚被别处改过。')
              return
            }
            setDraft({})
            setSaveState('saved')
          })
          .catch((error) => {
            setSaveState('error')
            setSaveError(String((error && error.message) || error))
          })
      }, [dirtyKeys, draft, form, snapshot.revision])

      // One code path for both buttons: the only difference is whether this pass is allowed to
      // touch anything. `dryRun: true` previews, `dryRun: false` archives for real, and omitting
      // it would fall back to whatever the saved configuration says.
      const runPass = React.useCallback((dryRun) => {
        setScanState('running')
        setScanReport(null)
        setScanPreview(null)
        fetch(API_BASE + '/run', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(typeof dryRun === 'boolean' ? { dryRun } : {}),
        })
          .then(async (response) => {
            // Read the body as text first. A route that never registered answers with an empty
            // reply, and `response.json()` on that throws "Unexpected end of JSON input", which
            // hides the one fact worth knowing: the host half did not serve this path.
            const text = await response.text()
            let payload = null
            try {
              payload = JSON.parse(text)
            } catch {
              payload = null
            }
            if (payload === null) {
              throw new Error(
                'HTTP ' + response.status + ' —— 宿主没有返回 JSON'
                + (text ? '：' + text.slice(0, 160) : '（响应为空：插件宿主侧可能还是旧版本，路由没注册；完全退出 DSH 再启动即可）'),
              )
            }
            if (!response.ok || payload.ok !== true) {
              throw new Error((payload && payload.error) || 'HTTP ' + response.status)
            }
            return payload
          })
          .then((payload) => {
            setScanReport(describeRun(payload.result))
            setScanPreview(payload.result && Array.isArray(payload.result.preview) ? payload.result.preview : null)
            if (payload.lastRun !== undefined) setHostLast(payload.lastRun)
            setScanState('done')
          })
          .catch((error) => {
            setScanReport('执行失败：' + String((error && error.message) || error))
            setScanState('error')
          })
      }, [])

      /**
       * Put back everything the last pass archived.
       *
       * The host remembers which ids it moved, so this is exact rather than heuristic. It is the
       * one action that makes "archive by mistake" cheap to correct, which is what lets the rest
       * of the plugin be permissive.
       */
      const undo = React.useCallback(() => {
        const sure = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm('把上一轮归档的会话全部恢复回列表？冷却记录也会一并清除。')
          : true
        if (!sure) return
        setUndoState('running')
        setUndoReport(null)
        fetch(API_BASE + '/undo', { method: 'POST', credentials: 'same-origin' })
          .then(async (response) => {
            const body = await response.text()
            let payload = null
            try {
              payload = JSON.parse(body)
            } catch {
              payload = null
            }
            if (payload === null) throw new Error('HTTP ' + response.status + ' —— 宿主没有返回 JSON')
            if (!response.ok) throw new Error(payload.error || 'HTTP ' + response.status)
            return payload
          })
          .then((payload) => {
            setUndoReport(
              '已恢复 ' + payload.undone + ' 个会话'
              + (payload.failed > 0 ? '，' + payload.failed + ' 个恢复失败（详见日志）' : ''),
            )
            setUndoState('done')
            if (payload.lastRun !== undefined) setHostLast(payload.lastRun)
          })
          .catch((error) => {
            setUndoReport('撤销失败：' + String((error && error.message) || error))
            setUndoState('error')
          })
      }, [])

      const undoCandidate = hostLast && Array.isArray(hostLast.archivedIds) ? hostLast.archivedIds.length : 0

      const scanNow = React.useCallback(() => runPass(true), [runPass])

      const archiveNow = React.useCallback(() => {
        const sure = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm('确定要立即归档吗？归档只是把会话从列表里收起来，随时可以取消归档，不会删除任何文件。')
          : true
        if (!sure) return
        runPass(false)
      }, [runPass])

      const inspect = React.useCallback(() => {
        const remoteSettings = ctx.remote && ctx.remote.settings
        if (!remoteSettings || typeof remoteSettings.describe !== 'function') {
          setDiagnostics('当前客户端没有暴露 remote.settings，无法列出自定义配置项。')
          return
        }
        setDiagnostics('正在查询…')
        Promise.resolve(remoteSettings.describe())
          .then((view) => {
            const entries = Array.isArray(view) ? view : (view && view.namespaces) || []
            const names = entries.map((entry) => String(entry && entry.ns))
            setDiagnostics(
              names.length === 0
                ? '宿主没有返回任何可编辑配置项。'
                : '可用配置项（共 ' + names.length + ' 个）：\n' + names.join('\n'),
            )
          })
          .catch((error) => setDiagnostics('查询失败：' + String((error && error.message) || error)))
      }, [ctx])

      if (snapshot.status === 'unavailable') {
        return h(
          'div',
          { style: style.wrap },
          h(
            'div',
            { style: style.notice },
            '还没有读取到 ' + NAMESPACE + ' 的配置。请确认插件已在「插件市场 → 已安装」里启用，然后重开这个面板。',
          ),
          h(
            'button',
            { type: 'button', style: style.button, onClick: inspect },
            '列出可用配置项',
          ),
          diagnostics ? h('pre', { style: style.pre }, diagnostics) : null,
        )
      }

      if (snapshot.status === 'loading' || snapshot.status === 'idle') {
        return h('div', { style: style.wrap }, h('div', { style: style.footer }, '正在读取配置…'))
      }

      const dirty = dirtyKeys.length > 0
      const saving = saveState === 'saving'
      const scanning = scanState === 'running'
      const effective = (key) => (key in draft ? draft[key] : value ? value[key] : undefined)

      // Bounds come from the host schema when it is available, so a number the page accepts is a
      // number the host will accept. `FIELDS` keeps a fallback copy only.
      const bounds = schemaBounds(snapshot.schema)
      const fieldByKey = {}
      for (const field of FIELDS) fieldByKey[field.key] = withBounds(field, bounds)

      const renderField = (key) => {
        const field = fieldByKey[key]
        if (!field) return null
        return h(Field, {
          key,
          field,
          current: effective(key),
          dirty: dirtyKeys.includes(key),
          onStage: (next) => stage(key, next),
        })
      }

      const groupNodes = GROUPS.map((group) => {
        const keys = group.keys.filter((key) => fieldByKey[key] !== undefined)
        if (keys.length === 0) return null
        return h(
          'section',
          { key: group.id, style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('div', { style: style.groupTitle }, group.title),
          h('div', { style: style.groupHint }, group.hint),
          ...keys.map(renderField),
        )
      })
      return h(
        'div',
        { style: style.wrap },
        h(
          'div',
          { style: style.bar },
          h(
            'div',
            { style: style.status },
            h('span', { style: style.badge }, effective('enabled') === true ? '已启用' : '已停用'),
            h('span', { style: style.badge }, effective('dryRun') === true ? '仅预览' : '真实归档'),
            h(
              'span',
              null,
              '闲置 ' + effective('idleHours') + ' 小时 → 归档；每 ' + effective('checkIntervalMinutes') + ' 分钟扫描一次',
            ),
          ),
          h('div', { style: style.barSpacer }),
          h(
            'button',
            {
              type: 'button',
              style: dirty && !saving ? style.buttonPrimary : { ...style.buttonPrimary, ...style.buttonDisabled },
              disabled: !dirty || saving,
              onClick: save,
            },
            saving ? '保存中…' : dirty ? '保存（' + dirtyKeys.length + '）' : '保存',
          ),
          h(
            'button',
            {
              type: 'button',
              style: dirty ? style.button : { ...style.button, ...style.buttonDisabled },
              disabled: !dirty || saving,
              onClick: revert,
            },
            '撤销',
          ),
          h(
            'button',
            {
              type: 'button',
              style: scanning ? { ...style.button, ...style.buttonDisabled } : style.button,
              disabled: scanning,
              onClick: scanNow,
            },
            scanning ? '运行中…' : '立即扫描一次',
          ),
          h(
            'button',
            {
              type: 'button',
              // Deliberately separate from the preview button: this one overrides the saved
              // dry-run setting for a single pass, so a user who keeps preview on can still
              // archive on demand without editing configuration.
              style: scanning ? { ...style.button, ...style.buttonDisabled } : style.button,
              disabled: scanning,
              onClick: archiveNow,
            },
            scanning ? '运行中…' : '立即归档',
          ),
          undoCandidate > 0
            ? h(
              'button',
              {
                type: 'button',
                style: scanning || undoState === 'running'
                  ? { ...style.button, ...style.buttonDisabled }
                  : style.button,
                disabled: scanning || undoState === 'running',
                onClick: undo,
              },
              undoState === 'running'
                ? '恢复中…'
                : '撤销上一次归档（' + undoCandidate + '）',
            )
            : null,
        ),
        dirty
          ? h('div', { style: style.hint }, '有 ' + dirtyKeys.length + ' 项改动还没保存：' + dirtyKeys.join('、'))
          : null,
        hostState === 'missing'
          ? h(
            'div',
            { style: style.error },
            '宿主侧没响应：插件后端可能还是旧版本（路由没注册）。完全退出 DSH 再启动即可；'
            + '在此之前「立即扫描一次」和「立即归档」都会失败，但保存配置不受影响。',
          )
          : null,
        saveError ? h('div', { style: style.error }, saveError) : null,
        saveState === 'saved' && !dirty ? h('div', { style: style.ok }, '已保存，下一轮扫描立即使用新配置。') : null,
        snapshot.error ? h('div', { style: style.error }, String(snapshot.error)) : null,
        scanReport ? h('pre', { style: style.pre }, scanReport) : null,
        undoReport
          ? h('div', { style: undoState === 'error' ? style.error : style.ok }, undoReport)
          : null,
        form && scanPreview ? h(PreviewList, { items: scanPreview }) : null,
        form ? null : h(OfflineNotice),
        ...(form ? groupNodes : []),
        h(
          'div',
          { style: style.footer },
          '改动先留在本页，点「保存」才一次性写入当前 profile 的配置补丁，写入后无需重启即可生效。',
        ),
      )
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: SECTION_ID,
            order: 60,
            label: () => '自动归档',
            inject: () => ({ ctx }),
          },
          Panel,
        ),
      )

      ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register({ name: 'plugins.bundle.config', key: NAMESPACE }, () => h(Panel, { ctx })),
      )
    }

    // `configForms` must be declared here. A cordis client Context throws
    // "cannot get property "configForms" without inject" on property access when the service was
    // not declared, so the runtime guard below cannot rescue an undeclared read: the read itself
    // is what throws. Declaring it is what makes the guard reachable.
    exports.inject = ['slots', 'configForms']
    exports.apply = apply
    // Exposed for the test that pins how the host schema is decoded. Keeping it here rather than
    // duplicating the parser in the test is the only way that test can catch a real drift.
    exports.__internals = { schemaBounds, boundsProblem, GROUPS }
    return module.exports
  },
})
