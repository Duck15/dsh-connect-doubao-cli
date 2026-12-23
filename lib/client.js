/**
 * dsh-connect-doubao-cli 的 Client 半区：在 DSH 设置页注册「豆包 CLI」配置页。
 *
 * 不依赖打包器：按 DSH 浏览器的 `window.__ModuleLoader__` 格式手写一个模块，
 * 只通过宿主提供的 `require("react")` 使用 React，不引用任何其它运行时包。
 * 配置读写走宿主的 `configForms` 服务：读取 `getSnapshot()`，修改后防抖
 * 自动保存（`mutate([{ op: 'set', path: [字段], value }])`），由 Host 侧
 * schemastery schema 校验并写入 profile patch，再通过 loader/volatile-update
 * 热更新到插件。
 *
 * @module dsh-connect-doubao-cli/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-connect-doubao-cli',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef, useSyncExternalStore } = React

    const CLIENT_NAME = 'dsh-connect-doubao-cli-client'
    const SECTION_ID = 'dsh-connect-doubao-cli'
    /** 设置命名空间候选：Loader 条目 id 可能是包名，也可能是 include:<包名>。 */
    const SETTINGS_NAMESPACE_CANDIDATES = [SECTION_ID, 'include:dsh-connect-doubao-cli']
    const STATUS_PATH = '/plugin/dsh-connect-doubao-cli/status'
    const REFRESH_PATH = '/plugin/dsh-connect-doubao-cli/refresh'
    const CHECKIN_PATH = '/plugin/dsh-connect-doubao-cli/checkin'
    const CREDIT_PATH = '/plugin/dsh-connect-doubao-cli/credit'
    const DIRECT_STATUS_PATH = '/plugin/dsh-connect-doubao-cli/direct/status'
    const DIRECT_LOGIN_START_PATH = '/plugin/dsh-connect-doubao-cli/direct/login/start'
    const DIRECT_LOGIN_POLL_PATH = '/plugin/dsh-connect-doubao-cli/direct/login/poll'
    const DIRECT_LOGIN_SEND_CODE_PATH = '/plugin/dsh-connect-doubao-cli/direct/login/send-code'
    const DIRECT_LOGIN_VERIFY_CODE_PATH = '/plugin/dsh-connect-doubao-cli/direct/login/verify-code'
    const DIRECT_LOGOUT_PATH = '/plugin/dsh-connect-doubao-cli/direct/logout'
    const DIRECT_TEST_PATH = '/plugin/dsh-connect-doubao-cli/direct/test'

    const DEFAULTS = {
      enableProvider: true,
      mode: 'proxy',
      cliPath: '',
      workspace: '',
      permissionMode: 'ask_risky',
      timeoutSeconds: 900,
      concurrency: 1,
      effort: '',
      hiddenModelIds: [],
      modelRefreshMinutes: 10,
      defaultContextWindow: 256000,
      defaultMaxTokens: 32768,
      maxPromptChars: 260000,
      includeSystemPrompt: true,
      thinkingNarration: true,
      thinkingTitlePassthrough: false,
      extraArgs: [],
      checkinEnabled: true,
      checkinHour: 8,
      checkinMinute: 10,
      checkinCookie: '',
      transport: 'stream-json',
      toolBridgeEnabled: true,
      toolWhitelist: [],
      mcpServerArgs: [],
    }

    const FIELDS = [
      { key: 'enableProvider', type: 'boolean', group: 'basic', label: '启用豆包 CLI 供应商', hint: '关闭后模型选择器里不再出现「豆包 CLI」分组，正在使用它的会话需要改选其它模型。' },
      { key: 'mode', type: 'select', group: 'basic', label: '连接模式', hint: '代理模式（默认）：通过本机已登录的 doubao CLI 发起调用。直连模式：优先复用本机已登录豆包 CLI 的登录态，未登录时在下方「直连登录」用豆包账号扫码登录（协议对齐官方 CLI），普通对话直接请求豆包大模型接口——不启动 CLI 子进程、冷启动更短、能透出真实思考过程；请求带 DSH 工具且开启「注入 DSH 工具」时，改走本机豆包 CLI 的 ACP Task 会话，由模型原生函数工具调用 DSH 工具。切换后即时生效。', options: [
        ['proxy', '代理模式（通过 doubao CLI，默认）'],
        ['direct', '直连模式（优先复用豆包 CLI 登录态，否则扫码登录）'],
      ] },
      { key: 'cliPath', type: 'string', group: 'basic', label: 'doubao 命令路径', hint: 'doubao 可执行文件的绝对路径或命令名。留空时按 PATH 查找 doubao。' },
      { key: 'workspace', type: 'string', group: 'basic', label: '工作目录', hint: '传给 doubao -C 的目录，必须是绝对路径。留空时使用 DSH 进程的当前目录。', absolutePath: true },

      { key: 'timeoutSeconds', type: 'number', group: 'invoke', label: '单次任务超时（秒）', hint: '范围 10–3600，默认 900。豆包 CLI 冷启动和执行工具可能耗时数分钟；超时后子进程会被终止。', min: 10, max: 3600, step: 1 },
      { key: 'concurrency', type: 'number', group: 'invoke', label: '最大并发任务数', hint: '范围 1–8，默认 1。主回复与会话标题等辅助请求共用这个队列；单账号建议保持 1。', min: 1, max: 8, step: 1 },
      { key: 'permissionMode', type: 'select', group: 'invoke', label: '工具审批模式', hint: '豆包 CLI 执行工具时的审批策略。需要它读写文件或执行命令时，可改为「全部放行」。', options: [
        ['ask_always', '每次询问（ask_always）'],
        ['ask_risky', '仅风险操作询问（ask_risky，默认）'],
        ['always_allow', '全部放行（always_allow）'],
      ] },
      { key: 'effort', type: 'select', group: 'invoke', label: '默认推理强度', hint: 'DSH 请求没有显式指定强度时使用；留空跟随所选模型自己的默认档位。仅对支持该档位的模型生效。', options: [
        ['', '跟随模型默认'],
        ['low', '低（low）'],
        ['medium', '中（medium）'],
        ['high', '高（high）'],
        ['xhigh', '超高（xhigh）'],
        ['max', '最高（max）'],
      ] },
      { key: 'includeSystemPrompt', type: 'boolean', group: 'invoke', label: '发送 DSH 系统提示词', hint: '开启时把 DSH 的系统提示词一并压平后发给豆包 CLI。关闭可显著缩短提示词，但模型看不到 DSH 的环境与指令说明。' },
      { key: 'thinkingTitlePassthrough', type: 'boolean', group: 'invoke', label: '透传思考标题块', hint: '开启后把豆包返回的思考标题直接填进 DSH 思考块（直连模式解析 thinking_block 的 streaming_title / finish_title；ACP 通道读取 agent_thought_chunk 的 _meta.title）。每个标题独立成一个思考块，且不再向模型追加「💭」旁白引导。' },
      { key: 'thinkingNarration', type: 'boolean', group: 'invoke', label: '显示文字思考', hint: '开启时引导豆包在每次回答或调用工具前先写一段以「💭」开头的思考文字，并放进独立的思考块显示（豆包 CLI 与 ACP Task 会话都不透出隐藏思维链）；仅直连无工具模式会透出真实思考块、不使用该引导。' },
      { key: 'maxPromptChars', type: 'number', group: 'invoke', label: '提示词字符上限', hint: '范围 1000–10000000，默认 260000。超长时保留最新的对话并截断较早的历史。', min: 1000, max: 10000000, step: 1000 },
      { key: 'extraArgs', type: 'list', group: 'invoke', label: '额外 CLI 参数', hint: '追加给 doubao 命令的高级参数，多个参数用空格或换行分隔，例如 --foo bar。留空不追加。', split: 'whitespace' },

      { key: 'transport', type: 'select', group: 'tools', label: '通信通道（仅代理模式）', hint: '仅代理模式有效。stream-json：工具由豆包 CLI 自己执行，DSH 工具不可调用（默认，稳定）。acp：通过 ACP 把 DSH 工具注入豆包，豆包可真正调用 DSH 工具（工具过程以思考块展示）。', options: [
        ['stream-json', 'stream-json（默认，CLI 内部工具）'],
        ['acp', 'acp（DSH 工具可被豆包调用）'],
      ] },
      { key: 'toolBridgeEnabled', type: 'boolean', group: 'tools', label: '注入 DSH 工具（原生 ACP 桥接）', hint: '默认开启。直连模式请求带 DSH 工具时，启动本机豆包 CLI 的 ACP Task 会话并把 DSH 工具以原生函数工具注入，调用转成 DSH 原生 tool-call 由 DSH 审批执行（关闭后退回提示词标签协议）。代理模式 transport=acp 下控制是否通过内置 stdio MCP server 注入 DSH 工具。' },
      { key: 'toolWhitelist', type: 'list', group: 'tools', label: '工具白名单', hint: '留空暴露全部 DSH 工具；非空时仅暴露列出的工具名（如 bash、read），多个用空格或换行分隔。', split: 'whitespace' },

      { key: 'checkinEnabled', type: 'boolean', group: 'checkin', label: '每日自动签到', hint: '每天定时调用豆包「天天领额度」活动接口领取签到额度。启动时若今天还没签且已过签到时刻，会尽快自动补签。' },
      { key: 'checkinHour', type: 'number', group: 'checkin', label: '签到时刻（小时）', hint: '北京时间 0–23，默认 8。', min: 0, max: 23, step: 1 },
      { key: 'checkinMinute', type: 'number', group: 'checkin', label: '签到时刻（分钟）', hint: '0–59，默认 10。', min: 0, max: 59, step: 1 },
      { key: 'checkinCookie', type: 'string', group: 'checkin', label: 'Cookie（可选）', hint: '手动指定的 doubao.com 登录 Cookie（需包含 sessionid=...）。留空时自动读取本机豆包工作桌面端或 Chromium 浏览器的登录 Cookie。签到与积分读取会使用这份 Cookie；直连模式优先复用本机豆包 CLI 登录态，此 Cookie 作为扫码登录前的回退来源。', placeholder: '留空自动读取本机登录态' },

      { key: 'hiddenModelIds', type: 'models', group: 'catalog', label: '模型列表', hint: '勾选要在 DSH 模型选择器里显示的模型；取消勾选即隐藏该模型。修改后即时生效，刷新模型目录可拉取 CLI 最新列表。', split: 'comma' },
      { key: 'modelRefreshMinutes', type: 'number', group: 'catalog', label: '模型目录缓存（分钟）', hint: '范围 1–1440，默认 10。修改命令路径或隐藏的模型后会自动重新拉取目录。', min: 1, max: 1440, step: 1 },
      { key: 'defaultContextWindow', type: 'number', group: 'catalog', label: '上下文窗口（token）', hint: '豆包 CLI 的模型列表不上报上下文窗口，这里统一填写给 DSH 使用的值，默认 256000。', min: 1024, max: 10000000, step: 1 },
      { key: 'defaultMaxTokens', type: 'number', group: 'catalog', label: '最大输出（token）', hint: '豆包 CLI 的模型列表不上报最大输出，这里统一填写给 DSH 使用的值，默认 32768。', min: 1, max: 10000000, step: 1 },

    ]

    const FIELD_BY_KEY = Object.fromEntries(FIELDS.map(field => [field.key, field]))
    const GROUPS = [
      { id: 'basic', title: '基本设置', description: '供应商开关与连接模式（代理 / 直连）。' },
      { id: 'invoke', title: '调用参数', description: '超时、并发、审批模式与提示词压平方式。' },
      { id: 'tools', title: '工具调用（ACP / 原生桥接）', description: 'DSH 工具注入与白名单：让豆包真正调用 DSH 工具（直连模式走 ACP 原生工具桥接，代理模式可选 acp 通道）。' },
      { id: 'checkin', title: '自动签到', description: '每天自动领取豆包「天天领额度」活动的签到额度。' },
      { id: 'catalog', title: '模型目录', description: '选择要在 DSH 里显示的模型，以及目录元数据。' },
      { id: 'advanced', title: '高级', description: '通常无需修改。' },
    ]

    const palette = {
      text: 'var(--dsw-alias-label-primary, #1f2328)',
      secondary: 'var(--dsw-alias-label-secondary, #6b7280)',
      tertiary: 'var(--dsw-alias-label-tertiary, #8b9099)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.28))',
      card: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.05))',
      input: 'var(--dsw-alias-bg-layer-3, transparent)',
      brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      ok: '#16a34a',
      error: '#dc2626',
    }

    const styles = {
      page: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0', color: palette.text, fontSize: '13px', lineHeight: '20px' },
      header: { display: 'flex', flexDirection: 'column', gap: '4px' },
      title: { margin: 0, fontSize: '16px', fontWeight: 600, lineHeight: '24px' },
      desc: { margin: 0, fontSize: '12px', lineHeight: '18px', color: palette.tertiary },
      statusBar: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px', padding: '10px 14px', borderRadius: '10px', border: `1px solid ${palette.border}`, background: palette.card, fontSize: '12px', color: palette.secondary },
      statusError: { color: palette.error },
      group: { border: `1px solid ${palette.border}`, borderRadius: '12px', padding: '4px 16px 6px', display: 'flex', flexDirection: 'column' },
      groupTitle: { margin: '12px 0 2px', fontSize: '13px', fontWeight: 600 },
      groupDesc: { margin: 0, fontSize: '12px', color: palette.tertiary, lineHeight: '18px' },
      row: { display: 'flex', flexDirection: 'column', gap: '3px', padding: '12px 0', borderTop: `1px solid ${palette.border}` },
      rowFirst: { borderTop: 'none', marginTop: '8px' },
      label: { fontSize: '13px', fontWeight: 500 },
      hint: { fontSize: '12px', lineHeight: '18px', color: palette.tertiary },
      controlWrap: { marginTop: '4px', maxWidth: '560px' },
      input: { width: '100%', boxSizing: 'border-box', height: '32px', padding: '0 10px', borderRadius: '8px', border: `1px solid ${palette.border}`, background: palette.input, color: 'inherit', fontSize: '13px', fontFamily: 'inherit', outline: 'none' },
      checkboxRow: { display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none' },
      checkbox: { width: '15px', height: '15px', accentColor: palette.brand, cursor: 'pointer' },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', paddingTop: '2px' },
      button: { height: '32px', padding: '0 16px', borderRadius: '8px', border: 'none', background: palette.brand, color: '#fff', fontSize: '13px', fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit' },
      buttonDisabled: { opacity: 0.55, cursor: 'default' },
      buttonGhost: { height: '32px', padding: '0 14px', borderRadius: '8px', border: `1px solid ${palette.border}`, background: 'transparent', color: palette.secondary, fontSize: '13px', cursor: 'pointer', fontFamily: 'inherit' },
      buttonSmall: { height: '24px', padding: '0 10px', borderRadius: '6px', border: `1px solid ${palette.border}`, background: 'transparent', color: palette.secondary, fontSize: '12px', cursor: 'pointer', fontFamily: 'inherit' },
      message: { fontSize: '12px', lineHeight: '18px' },
      notice: { padding: '14px 16px', borderRadius: '10px', border: `1px solid ${palette.border}`, background: palette.card, color: palette.secondary, fontSize: '13px', lineHeight: '20px' },
      modelList: { marginTop: '4px', border: `1px solid ${palette.border}`, borderRadius: '8px', maxHeight: '320px', overflowY: 'auto', padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: '2px' },
      modelRow: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', cursor: 'pointer', userSelect: 'none' },
      modelName: { fontSize: '13px', color: palette.text },
      modelId: { fontSize: '11px', color: palette.tertiary, fontFamily: 'ui-monospace, Menlo, monospace' },
      modelBadge: { fontSize: '11px', color: palette.tertiary, border: `1px solid ${palette.border}`, borderRadius: '4px', padding: '0 4px' },
      modelToolbar: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12px', color: palette.tertiary },
      creditChip: { display: 'inline-flex', alignItems: 'center', gap: '4px', margin: '0 6px', padding: '0 8px', height: '22px', borderRadius: '11px', border: `1px solid ${palette.border}`, background: palette.card, fontSize: '12px', lineHeight: '20px', color: palette.secondary, whiteSpace: 'nowrap', userSelect: 'none' },
      creditRefreshing: { opacity: 0.6 },
    }

    function resolveRequestUrl(logical) {
      try {
        const base = globalThis.document && globalThis.document.baseURI
        if (!base) return logical
        const url = new URL(logical.replace(/^\//, ''), base)
        return url.pathname + url.search
      } catch {
        return logical
      }
    }

    function parseList(text, split) {
      if (typeof text !== 'string') return []
      const parts = split === 'whitespace' ? text.split(/\s+/) : text.split(/[\n,，]+/)
      return parts.map(part => part.trim()).filter(part => part !== '')
    }

    /** 把 Host 的已解析配置值转成可编辑草稿（数字与列表都先变成字符串）。 */
    function toDraft(value) {
      const source = value !== null && typeof value === 'object' ? value : DEFAULTS
      const draft = {}
      for (const field of FIELDS) {
        const raw = source[field.key] !== undefined ? source[field.key] : DEFAULTS[field.key]
        if (field.type === 'boolean') draft[field.key] = raw === true
        else if (field.type === 'list' || field.type === 'models') draft[field.key] = Array.isArray(raw) ? raw.join(field.split === 'whitespace' ? ' ' : ', ') : String(raw ?? '')
        else draft[field.key] = raw === undefined || raw === null ? '' : String(raw)
      }
      return draft
    }

    /** 把已解析配置值转成类型化的已保存快照，用于和草稿比较是否改动。 */
    function toSaved(value) {
      const source = value !== null && typeof value === 'object' ? value : DEFAULTS
      const saved = {}
      for (const field of FIELDS) {
        const raw = source[field.key] !== undefined ? source[field.key] : DEFAULTS[field.key]
        if (field.type === 'boolean') saved[field.key] = raw === true
        else if (field.type === 'number') saved[field.key] = Number(raw)
        else if (field.type === 'list' || field.type === 'models') saved[field.key] = Array.isArray(raw) ? raw.map(String) : parseList(String(raw), field.split)
        else saved[field.key] = String(raw ?? '')
      }
      return saved
    }

    /** 校验并转换草稿，返回 { values } 或 { error }。 */
    function parseDraft(draft) {
      const values = {}
      for (const field of FIELDS) {
        const key = field.key
        if (field.type === 'boolean') {
          values[key] = draft[key] === true
          continue
        }
        if (field.type === 'number') {
          const text = String(draft[key] ?? '').trim()
          const num = Number(text)
          if (text === '' || !Number.isFinite(num) || !Number.isInteger(num)) {
            return { error: `「${field.label}」必须是整数。` }
          }
          if (num < field.min || num > field.max) {
            return { error: `「${field.label}」必须在 ${field.min}–${field.max} 之间。` }
          }
          values[key] = num
          continue
        }
        if (field.type === 'list' || field.type === 'models') {
          values[key] = parseList(String(draft[key] ?? ''), field.split)
          continue
        }
        const text = String(draft[key] ?? '').trim()
        if (field.required && text === '') return { error: `「${field.label}」不能为空。` }
        if (field.pattern && text !== '' && !field.pattern.test(text)) {
          return { error: `「${field.label}」格式不正确：${field.patternHint}。` }
        }
        if (field.absolutePath && text !== '' && !/^([A-Za-z]:[\\/]|\/)/.test(text)) {
          return { error: `「${field.label}」必须是绝对路径，或留空。` }
        }
        if (field.type === 'select') {
          const allowed = field.options.map(option => option[0])
          if (!allowed.includes(text)) return { error: `「${field.label}」取值无效。` }
        }
        values[key] = text
      }
      return { values }
    }

    function sameJson(a, b) {
      return JSON.stringify(a) === JSON.stringify(b)
    }

    function Control({ field, value, disabled, onChange }) {
      if (field.type === 'boolean') {
        return h('label', { style: styles.checkboxRow },
          h('input', {
            type: 'checkbox',
            style: styles.checkbox,
            checked: value === true,
            disabled,
            onChange: event => onChange(field.key, event.target.checked),
          }),
          h('span', { style: styles.label }, '已开启'),
        )
      }
      if (field.type === 'models') {
        return h(ModelListField, { value, disabled, onChange: next => onChange(field.key, next) })
      }
      if (field.type === 'select') {
        return h('select', {
          style: styles.input,
          value: String(value ?? ''),
          disabled,
          onChange: event => onChange(field.key, event.target.value),
        }, field.options.map(option => h('option', { key: option[0], value: option[0] }, option[1])))
      }
      if (field.type === 'number') {
        return h('input', {
          type: 'number',
          style: styles.input,
          value: String(value ?? ''),
          min: field.min,
          max: field.max,
          step: field.step || 1,
          disabled,
          onChange: event => onChange(field.key, event.target.value),
        })
      }
      return h('input', {
        type: 'text',
        style: styles.input,
        value: String(value ?? ''),
        placeholder: field.placeholder || '',
        disabled,
        spellCheck: false,
        autoComplete: 'off',
        onChange: event => onChange(field.key, event.target.value),
      })
    }

    function ModelListField({ value, disabled, onChange }) {
      const [catalog, setCatalog] = useState(null)
      const [busy, setBusy] = useState(false)

      const load = async (refresh, isCancelled) => {
        if (typeof fetch !== 'function') return
        const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false
        try {
          const response = await fetch(resolveRequestUrl(refresh ? REFRESH_PATH : STATUS_PATH), {
            method: refresh ? 'POST' : 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          if (cancelled()) return
          const list = Array.isArray(data.allModels) ? data.allModels : Array.isArray(data.models) ? data.models : []
          setCatalog({ models: list, error: typeof data.lastError === 'string' ? data.lastError : '' })
        } catch (error) {
          if (cancelled()) return
          setCatalog(prev => (prev !== null && Array.isArray(prev.models) && prev.models.length > 0)
            ? prev
            : { models: [], error: error instanceof Error ? error.message : String(error) })
        }
      }

      useEffect(() => {
        let cancelled = false
        void load(false, () => cancelled)
        return () => { cancelled = true }
      }, [])

      const rawList = parseList(String(value ?? ''), 'comma')
      const hiddenKeys = new Set(rawList.map(item => item.toLowerCase()))
      const models = catalog?.models ?? []

      const toggleModel = (model, visible) => {
        const keys = new Set([String(model.id).toLowerCase(), String(model.name).toLowerCase()])
        const next = rawList.filter(item => !keys.has(item.toLowerCase()))
        if (!visible) next.push(model.id)
        onChange(next.join(', '))
      }

      const refresh = async () => {
        setBusy(true)
        try {
          await load(true, () => false)
        } finally {
          setBusy(false)
        }
      }

      const visibleCount = models.filter(model => !hiddenKeys.has(String(model.id).toLowerCase()) && !hiddenKeys.has(String(model.name).toLowerCase())).length

      return h('div', null,
        h('div', { style: styles.modelToolbar },
          h('span', null, catalog === null
            ? '正在读取模型列表…'
            : models.length > 0
              ? `共 ${models.length} 个模型，已显示 ${visibleCount} 个`
              : '暂无模型列表'),
          h('button', {
            type: 'button',
            style: Object.assign({}, styles.buttonSmall, busy ? styles.buttonDisabled : null),
            disabled: busy,
            onClick: () => { void refresh() },
          }, busy ? '刷新中…' : '刷新模型目录'),
        ),
        catalog !== null && catalog.error ? h('div', { style: Object.assign({}, styles.hint, { color: palette.error }) }, `读取模型列表失败：${catalog.error}`) : null,
        models.length > 0 ? h('div', { style: styles.modelList },
          models.map((model) => {
            const hidden = hiddenKeys.has(String(model.id).toLowerCase()) || hiddenKeys.has(String(model.name).toLowerCase())
            return h('label', { key: model.id, style: styles.modelRow },
              h('input', {
                type: 'checkbox',
                style: styles.checkbox,
                checked: !hidden,
                disabled,
                onChange: event => toggleModel(model, event.target.checked),
              }),
              h('span', { style: styles.modelName }, model.name),
              h('span', { style: styles.modelId }, model.id),
              model.isDefault === true ? h('span', { style: styles.modelBadge }, '默认') : null,
              hidden ? h('span', { style: styles.modelBadge }, '已隐藏') : null,
            )
          }),
        ) : null,
      )
    }

    function FieldRow({ field, value, disabled, first, onChange }) {
      return h('div', { style: first ? Object.assign({}, styles.row, styles.rowFirst) : styles.row },
        h('div', { style: styles.label }, field.label),
        h('div', { style: styles.hint }, field.hint),
        h('div', { style: styles.controlWrap },
          h(Control, { field, value, disabled, onChange }),
        ),
      )
    }

    function formatBeijingTime(iso) {
      try {
        const parts = new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        }).formatToParts(new Date(iso))
        const pick = type => (parts.find(part => part.type === type) || {}).value || ''
        return `${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`
      } catch {
        return String(iso)
      }
    }

    function checkinSummary(checkin) {
      if (!checkin || checkin.enabled !== true) return '签到：已关闭'
      if (checkin.running === true) return '签到：进行中…'
      const today = checkin.today || {}
      let text
      if (today.ok === true) {
        text = `签到：今日已签${today.credit ? ` +${today.credit}` : ''}${today.continuousDays ? ` · 连续 ${today.continuousDays} 天` : ''}`
      } else if (today.error) {
        text = `签到：今日未完成（${today.error}）`
      } else {
        text = '签到：今日未签'
      }
      if (checkin.nextRunAt) text += ` · 下次 ${formatBeijingTime(checkin.nextRunAt)}`
      return text
    }

    /** 积分显示文本；没有数据时返回 undefined（不显示）。 */
    function creditSummary(credit) {
      if (!credit || typeof credit.amount !== 'number' || credit.amount < 0) return undefined
      let text = `积分 ${credit.amount}`
      if (credit.updatedAt) text += `（${formatBeijingTime(credit.updatedAt)} 更新）`
      if (credit.error) text += ` · 刷新失败：${credit.error}`
      return text
    }

    function StatusBar(props) {
      const refreshKey = props && props.refreshKey !== undefined ? props.refreshKey : 0
      const modeOverride = props && (props.modeOverride === 'direct' || props.modeOverride === 'proxy') ? props.modeOverride : undefined
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [checkinBusy, setCheckinBusy] = useState(false)
      const [creditBusy, setCreditBusy] = useState(false)
      const [failed, setFailed] = useState(false)

      const load = useCallback(async (refresh) => {
        try {
          const response = await fetch(resolveRequestUrl(refresh ? REFRESH_PATH : STATUS_PATH), {
            method: refresh ? 'POST' : 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const next = await response.json()
          setStatus(next)
          setFailed(false)
        } catch {
          setFailed(true)
        }
      }, [])

      useEffect(() => { void load(false) }, [load, refreshKey])

      if (failed && status === null) return null
      if (status === null) return null

      const mode = modeOverride !== undefined ? modeOverride : (status.mode === 'direct' ? 'direct' : 'proxy')
      const cli = status.cli || {}
      const direct = status.direct || {}
      let parts
      if (mode === 'direct') {
        const directText = direct.loggedIn === true
          ? (direct.error ? `直连登录异常：${direct.error}` : `直连登录：已登录（${direct.source || '直连登录'}）`)
          : '直连登录：未登录'
        parts = [`模式：直连`, directText, `${status.modelCount ?? 0} 个模型`]
      } else {
        const stateText = cli.installed === false
          ? '未安装'
          : cli.loggedIn === true
            ? `已登录${cli.version ? ` · 版本 ${cli.version}` : ''}`
            : '未登录'
        parts = [`模式：代理`, `命令：${cli.command || 'doubao'}`, stateText, `${status.modelCount ?? 0} 个模型`]
      }
      if (status.enabled === false) parts.unshift('供应商已停用')
      if (status.lastError && (mode === 'direct' ? !/尚未登录/.test(status.lastError) : status.ok !== true)) parts.push(status.lastError)
      const checkin = status.checkin || {}
      const checkinText = checkinSummary(checkin)
      const credit = status.credit || {}
      const creditText = creditSummary(credit)

      return h('div', { style: styles.statusBar },
        h('span', { style: status.lastError ? styles.statusError : undefined }, parts.join(' · ')),
        h('span', { style: Object.keys(checkin.today || {}).length > 0 && checkin.today.ok !== true && checkin.today.error ? styles.statusError : undefined }, checkinText),
        creditText !== undefined ? h('span', null, creditText) : null,
        h('button', {
          type: 'button',
          style: Object.assign({}, styles.buttonSmall, creditBusy ? styles.buttonDisabled : null),
          disabled: creditBusy,
          onClick: async () => {
            setCreditBusy(true)
            try {
              const response = await fetch(resolveRequestUrl(CREDIT_PATH), {
                method: 'POST',
                credentials: 'same-origin',
                headers: { accept: 'application/json' },
              })
              if (response.ok) {
                const next = await response.json()
                setStatus(next)
                setFailed(false)
              } else {
                await load(true)
              }
            } catch {
              await load(true)
            } finally {
              setCreditBusy(false)
            }
          },
        }, creditBusy ? '读取中…' : '刷新积分'),
        h('button', {
          type: 'button',
          style: Object.assign({}, styles.buttonSmall, checkinBusy ? styles.buttonDisabled : null),
          disabled: checkinBusy,
          onClick: async () => {
            setCheckinBusy(true)
            try {
              const response = await fetch(resolveRequestUrl(CHECKIN_PATH), {
                method: 'POST',
                credentials: 'same-origin',
                headers: { accept: 'application/json' },
              })
              if (response.ok) {
                const next = await response.json()
                setStatus(next)
                setFailed(false)
              } else {
                await load(true)
              }
            } catch {
              await load(true)
            } finally {
              setCheckinBusy(false)
            }
          },
        }, checkinBusy ? '签到中…' : '立即签到'),
        h('button', {
          type: 'button',
          style: Object.assign({}, styles.buttonSmall, busy ? styles.buttonDisabled : null),
          disabled: busy,
          onClick: async () => {
            setBusy(true)
            await load(true)
            setBusy(false)
          },
        }, busy ? '刷新中…' : '刷新模型目录'),
      )
    }

    // ---------------------------------------------------------------------------
    // 直连登录（直连模式）：扫码登录、登录态展示、退出与连通性测试
    // ---------------------------------------------------------------------------

    function DirectLoginPanel(props) {
      const mode = props && props.mode === 'direct' ? 'direct' : 'proxy'
      const onChanged = props && typeof props.onChanged === 'function' ? props.onChanged : undefined
      const [status, setStatus] = useState(null)
      const [login, setLogin] = useState(null)
      const [phase, setPhase] = useState('idle')
      const [message, setMessage] = useState('')
      const [verification, setVerification] = useState(null)
      const [code, setCode] = useState('')
      const [smsBusy, setSmsBusy] = useState('')
      const [smsSent, setSmsSent] = useState(false)
      const [smsError, setSmsError] = useState('')
      const [busy, setBusy] = useState(false)
      const [testBusy, setTestBusy] = useState(false)
      const [testResult, setTestResult] = useState(null)
      const aliveRef = useRef(true)
      const pollTimerRef = useRef(null)

      const clearTimer = () => {
        if (pollTimerRef.current !== null && pollTimerRef.current !== undefined) {
          clearTimeout(pollTimerRef.current)
          pollTimerRef.current = null
        }
      }

      const refresh = useCallback(async () => {
        if (typeof fetch !== 'function') return
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_STATUS_PATH), {
            method: 'GET',
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          })
          if (!response.ok) return
          const data = await response.json()
          if (aliveRef.current) setStatus(data)
        } catch {
          // 静默：面板保留上次状态
        }
      }, [])

      useEffect(() => {
        aliveRef.current = true
        void refresh()
        return () => {
          aliveRef.current = false
          clearTimer()
        }
      }, [refresh])

      const schedulePoll = (loginId) => {
        clearTimer()
        pollTimerRef.current = setTimeout(() => { void poll(loginId) }, 1500)
        if (typeof pollTimerRef.current === 'object' && pollTimerRef.current !== null && typeof pollTimerRef.current.unref === 'function') {
          pollTimerRef.current.unref()
        }
      }

      const poll = async (loginId) => {
        if (!aliveRef.current) return
        clearTimer()
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_LOGIN_POLL_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ loginId }),
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!aliveRef.current) return
          if (!response.ok || data.ok === false) {
            setPhase('error')
            setMessage(data.error || `查询扫码状态失败（HTTP ${response.status}）`)
            return
          }
          if (data.message) setMessage(data.message)
          if (data.status === 'confirmed') {
            setPhase('confirmed')
            setLogin(null)
            setVerification(null)
            setMessage('登录成功')
            await refresh()
            if (onChanged) onChanged()
            return
          }
          if (data.status === 'verification_required') {
            setPhase('verification_required')
            setVerification(data.verification || { mobile: '', smsAvailable: false, ways: [] })
            setSmsError('')
            if (data.message) setMessage(data.message)
            return
          }
          if (data.status === 'expired' || data.status === 'cancelled' || data.status === 'error') {
            setPhase(data.status === 'error' ? 'error' : data.status)
            return
          }
          setPhase(data.status || 'waiting_scan')
          schedulePoll(loginId)
        } catch (error) {
          if (!aliveRef.current) return
          setPhase('error')
          setMessage(error instanceof Error ? error.message : String(error))
        }
      }

      const startLogin = async () => {
        setBusy(true)
        setTestResult(null)
        setMessage('')
        setVerification(null)
        setCode('')
        setSmsBusy('')
        setSmsSent(false)
        setSmsError('')
        setPhase('starting')
        clearTimer()
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_LOGIN_START_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: '{}',
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!response.ok || data.ok === false || typeof data.loginId !== 'string' || data.loginId === '' || typeof data.qrDataUrl !== 'string' || data.qrDataUrl === '') {
            throw new Error(data.error || `获取二维码失败（HTTP ${response.status}）`)
          }
          if (!aliveRef.current) return
          setLogin({ loginId: data.loginId, qrDataUrl: data.qrDataUrl, expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '' })
          setPhase(data.status || 'waiting_scan')
          setMessage(data.message || '请使用豆包 App（或飞书 App）扫码并确认登录')
          schedulePoll(data.loginId)
        } catch (error) {
          if (!aliveRef.current) return
          setPhase('error')
          setMessage(error instanceof Error ? error.message : String(error))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const sendCode = async () => {
        if (login === null || smsBusy !== '') return
        setSmsBusy('send')
        setSmsError('')
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_LOGIN_SEND_CODE_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ loginId: login.loginId }),
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!aliveRef.current) return
          if (!response.ok || data.ok === false) {
            setSmsError(data.error || `发送验证码失败（HTTP ${response.status}）`)
          } else {
            setSmsSent(true)
            if (data.message) setMessage(data.message)
          }
        } catch (error) {
          if (aliveRef.current) setSmsError(error instanceof Error ? error.message : String(error))
        } finally {
          if (aliveRef.current) setSmsBusy('')
        }
      }

      const submitCode = async () => {
        if (login === null || smsBusy !== '' || code === '') return
        setSmsBusy('verify')
        setSmsError('')
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_LOGIN_VERIFY_CODE_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: JSON.stringify({ loginId: login.loginId, code }),
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!aliveRef.current) return
          if (!response.ok || data.ok === false) {
            setSmsError(data.error || `提交验证码失败（HTTP ${response.status}）`)
            return
          }
          if (data.message) setMessage(data.message)
          if (data.status === 'confirmed') {
            setPhase('confirmed')
            setLogin(null)
            setVerification(null)
            setCode('')
            setMessage('登录成功')
            await refresh()
            if (onChanged) onChanged()
            return
          }
          if (data.status === 'verification_required') {
            setPhase('verification_required')
            setVerification(data.verification || verification)
            setSmsError(data.message || '身份验证未通过，请重新验证')
            return
          }
          if (data.status === 'expired' || data.status === 'cancelled' || data.status === 'error') {
            setPhase(data.status === 'error' ? 'error' : data.status)
            return
          }
          setPhase(data.status || 'waiting_scan')
          schedulePoll(login.loginId)
        } catch (error) {
          if (aliveRef.current) setSmsError(error instanceof Error ? error.message : String(error))
        } finally {
          if (aliveRef.current) setSmsBusy('')
        }
      }

      const logout = async () => {
        setBusy(true)
        setTestResult(null)
        clearTimer()
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_LOGOUT_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: '{}',
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!aliveRef.current) return
          if (response.ok && data.ok !== false) {
            setStatus(data)
            setLogin(null)
            setVerification(null)
            setCode('')
            setSmsError('')
            setSmsSent(false)
            setPhase('idle')
            setMessage('已退出直连登录')
            if (onChanged) onChanged()
          } else {
            setMessage(data.error || `退出失败（HTTP ${response.status}）`)
          }
        } catch (error) {
          if (aliveRef.current) setMessage(error instanceof Error ? error.message : String(error))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const runTest = async () => {
        setTestBusy(true)
        setTestResult(null)
        try {
          const response = await fetch(resolveRequestUrl(DIRECT_TEST_PATH), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { accept: 'application/json', 'content-type': 'application/json' },
            body: '{}',
          })
          const data = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {}
          if (!aliveRef.current) return
          if (!response.ok) {
            setTestResult({ ok: false, error: data.error || `HTTP ${response.status}` })
          } else {
            setTestResult(data)
          }
        } catch (error) {
          if (aliveRef.current) setTestResult({ ok: false, error: error instanceof Error ? error.message : String(error) })
        } finally {
          if (aliveRef.current) setTestBusy(false)
        }
      }

      const direct = status || {}
      const loggedIn = direct.loggedIn === true
      const statusText = status === null
        ? '正在读取直连登录状态…'
        : loggedIn
          ? `已登录 · ${direct.source || '已登录'}${direct.savedAt ? `（${formatBeijingTime(direct.savedAt)} 登录）` : ''}${direct.error ? ` · ${direct.error}` : ''}`
          : `未登录 · ${direct.message || '请在下方扫码登录'}`
      const phaseText = phase === 'starting'
        ? '正在获取登录二维码…'
        : phase === 'scanned'
          ? '已扫码，请在手机上确认登录…'
          : phase === 'verification_required'
            ? '需要完成身份验证'
            : phase === 'waiting_scan'
              ? '等待扫码…'
              : ''

      return h('div', { style: styles.group },
        h('div', null,
          h('div', { style: styles.groupTitle }, '直连登录（直连模式）'),
          h('div', { style: styles.groupDesc }, mode === 'direct'
            ? '当前为直连模式：已登录本机豆包 CLI 时自动复用其登录态与设备 ID（无需再次扫码）；未登录时可在下方扫码登录。登录后直接请求豆包大模型接口，不启动 CLI 子进程。'
            : '当前为代理模式（通过 doubao CLI 调用）；切换到「直连模式」后，会优先复用本机豆包 CLI 的登录态（无需再次扫码），未登录时在这里扫码登录即可。'),
        ),
        h('div', { style: Object.assign({}, styles.row, styles.rowFirst) },
          h('div', { style: styles.label }, '登录状态'),
          h('div', { style: Object.assign({}, styles.hint, loggedIn ? { color: palette.ok } : null) }, statusText),
          h('div', { style: Object.assign({}, styles.controlWrap, { display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '8px' }) },
            h('button', {
              type: 'button',
              style: Object.assign({}, styles.button, busy ? styles.buttonDisabled : null),
              disabled: busy,
              onClick: () => { void startLogin() },
            }, busy ? '处理中…' : (loggedIn ? '重新扫码登录' : '扫码登录')),
            loggedIn ? h('button', {
              type: 'button',
              style: Object.assign({}, styles.buttonGhost, busy ? styles.buttonDisabled : null),
              disabled: busy,
              onClick: () => { void logout() },
            }, '退出直连登录') : null,
            h('button', {
              type: 'button',
              style: Object.assign({}, styles.buttonGhost, testBusy ? styles.buttonDisabled : null),
              disabled: testBusy,
              onClick: () => { void runTest() },
            }, testBusy ? '测试中…' : '测试直连'),
          ),
          login !== null && typeof login.qrDataUrl === 'string' && login.qrDataUrl !== ''
            ? h('div', { style: { display: 'flex', gap: '14px', alignItems: 'flex-start', flexWrap: 'wrap', marginTop: '10px' } },
                h('img', {
                  src: login.qrDataUrl,
                  alt: '豆包登录二维码',
                  width: 176,
                  height: 176,
                  style: { width: '176px', height: '176px', borderRadius: '8px', border: `1px solid ${palette.border}`, background: '#fff' },
                }),
                h('div', { style: Object.assign({}, styles.hint, { maxWidth: '360px' }) },
                  h('div', null, '请使用豆包 App（或飞书 App）扫码并确认登录（确认后保持本页面打开，状态会自动刷新）。'),
                  h('div', { style: { marginTop: '6px', color: palette.secondary } }, '若手机提示「新设备登录」，按手机提示确认即可；若随后出现「为保证账号安全，暂不支持此操作」（错误码 2046），需要在下方面板完成身份验证（推荐短信验证码），验证通过后会自动完成登录。'),
                  phaseText !== '' ? h('div', { style: { marginTop: '6px', color: palette.secondary } }, phaseText) : null,
                  phase === 'expired' || phase === 'cancelled' ? h('div', { style: { marginTop: '6px', color: palette.error } }, '二维码已失效，请点击「重新扫码登录」。') : null,
                ),
              )
            : null,
          message !== '' ? h('div', {
            style: Object.assign({}, styles.hint, {
              marginTop: '8px',
              color: phase === 'error' || phase === 'expired' || phase === 'cancelled' ? palette.error : palette.secondary,
            }),
          }, message) : null,
          phase === 'verification_required' && verification !== null
            ? h('div', {
                style: {
                  marginTop: '10px',
                  padding: '12px',
                  borderRadius: '8px',
                  border: `1px solid ${palette.border}`,
                },
              },
              h('div', { style: styles.label }, '账号身份验证'),
              h('div', { style: Object.assign({}, styles.hint, { marginTop: '4px' }) }, verification.smsAvailable !== false && verification.mobile
                ? `为保障账号安全，请完成短信验证：验证码将发送至绑定手机号 ${verification.mobile}。`
                : '为保障账号安全，请完成身份验证（当前仅支持短信验证码方式）。'),
              Array.isArray(verification.ways) && verification.ways.length > 0
                ? h('div', { style: Object.assign({}, styles.hint, { marginTop: '4px', color: palette.secondary }) }, `可选验证方式：${verification.ways.map(item => item.label || item.way).join(' / ')}`)
                : null,
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '10px' } },
                h('input', {
                  type: 'text',
                  inputMode: 'numeric',
                  maxLength: 6,
                  value: code,
                  placeholder: '6 位短信验证码',
                  disabled: smsBusy !== '',
                  onChange: event => {
                    const raw = event && event.target && typeof event.target.value === 'string' ? event.target.value : ''
                    setCode(raw.replace(/\D/g, '').slice(0, 6))
                  },
                  style: {
                    height: '32px',
                    width: '160px',
                    padding: '0 10px',
                    borderRadius: '6px',
                    border: `1px solid ${palette.border}`,
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: '13px',
                    boxSizing: 'border-box',
                  },
                }),
                h('button', {
                  type: 'button',
                  style: Object.assign({}, styles.buttonGhost, smsBusy !== '' ? styles.buttonDisabled : null),
                  disabled: smsBusy !== '',
                  onClick: () => { void sendCode() },
                }, smsBusy === 'send' ? '发送中…' : (smsSent ? '重新发送验证码' : '发送验证码')),
                h('button', {
                  type: 'button',
                  style: Object.assign({}, styles.button, smsBusy !== '' || code.length !== 6 ? styles.buttonDisabled : null),
                  disabled: smsBusy !== '' || code.length !== 6,
                  onClick: () => { void submitCode() },
                }, smsBusy === 'verify' ? '验证中…' : '提交验证'),
              ),
              smsError !== '' ? h('div', { style: Object.assign({}, styles.hint, { marginTop: '6px', color: palette.error }) }, smsError) : null,
              h('div', { style: Object.assign({}, styles.hint, { marginTop: '6px', color: palette.secondary }) }, '收不到短信可点击「重新扫码登录」重新开始；验证通过后会自动保存登录态。'),
            )
            : null,
          testResult !== null ? h('div', {
            style: Object.assign({}, styles.hint, {
              marginTop: '8px',
              color: testResult.ok === true ? palette.ok : palette.error,
            }),
          }, testResult.ok === true
            ? `直连测试成功（${testResult.model || '默认模型'} · ${testResult.elapsedMs ?? 0}ms）：${testResult.text || '（空回复）'}`
            : `直连测试失败：${testResult.error || '未知错误'}`) : null,
        ),
      )
    }

    // ---------------------------------------------------------------------------
    // 输入框旁的积分角标（conversation.input.right：渲染在模型选择框左侧）
    // ---------------------------------------------------------------------------

    /** 会话当前指向的 provider 路由；`next` 优先于 `lastUsed`，`-vision` 后缀映射回源路由。 */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider
      if (typeof provider !== 'string' || provider === '') return undefined
      return provider.endsWith('-vision') ? provider.slice(0, -'-vision'.length) : provider
    }

    /** 从 /status 读取积分，挂载时与每 10 分钟各取一次。 */
    function ComposerCreditChip() {
      const [credit, setCredit] = useState(null)

      useEffect(() => {
        let cancelled = false
        const load = async () => {
          if (typeof fetch !== 'function') return
          try {
            const response = await fetch(resolveRequestUrl(STATUS_PATH), {
              method: 'GET',
              credentials: 'same-origin',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) return
            const data = await response.json()
            if (!cancelled) setCredit(data.credit ?? null)
          } catch {
            // 静默：角标拿不到数据就不显示
          }
        }
        void load()
        const timer = setInterval(load, 10 * 60_000)
        // 测试环境（Node）里避免未清理的定时器挂住进程；浏览器里没有 unref，无影响。
        if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') timer.unref()
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [])

      const text = creditSummary(credit)
      if (text === undefined) return null
      return h('span', {
        style: Object.assign({}, styles.creditChip, credit?.refreshing === true ? styles.creditRefreshing : null),
        title: '豆包账号积分（剩余可用额度，来自订阅概览接口）',
      }, `🪙 ${text.replace(/（.*$/, '')}`)
    }

    /**
     * 积分角标门控：只有当会话选中的模型属于「豆包 CLI」时才渲染，
     * 判定读宿主的 modelSelection 投影（next 优先于 lastUsed）。
     */
    function ComposerCreditGate(props) {
      const useProjection = props && props.useProjection
      const projection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined
      const provider = selectedProviderOf(projection)
      if (provider !== 'doubao-cli') return null
      return h(ComposerCreditChip, null)
    }

    function SettingsForm({ settingsScope }) {
      const subscribe = useCallback(listener => settingsScope.subscribe(listener), [settingsScope])
      const getSnapshot = useCallback(() => settingsScope.getSnapshot(), [settingsScope])
      const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

      const [draft, setDraft] = useState(() => toDraft(snapshot.value))
      const [saving, setSaving] = useState(false)
      const [message, setMessage] = useState(null)
      const [statusEpoch, setStatusEpoch] = useState(0)
      const draftRef = useRef(draft)
      const dirtyRef = useRef(false)
      const savingRef = useRef(false)

      const valueKey = JSON.stringify(snapshot.value === undefined ? null : snapshot.value)
      const revisionKey = snapshot.revision
      useEffect(() => {
        // 有未保存的本地改动时不覆盖草稿；保存完成、宿主值更新后再回填。
        if (dirtyRef.current) return
        const next = toDraft(snapshot.value)
        draftRef.current = next
        setDraft(next)
      }, [settingsScope, valueKey, revisionKey, saving])

      const writable = snapshot.writable === true

      const updateDraft = useCallback((next) => {
        draftRef.current = next
        dirtyRef.current = true
        setDraft(next)
        setMessage(null)
      }, [])

      const updateField = useCallback((key, value) => {
        updateDraft(Object.assign({}, draftRef.current, { [key]: value }))
      }, [updateDraft])

      // 即时保存：草稿变化后短暂防抖再写入宿主。同一时刻只允许一个 mutate
      // 在途，期间产生的新改动会在本次结束后自动再保存一次。
      const flushSave = useCallback(async () => {
        if (savingRef.current) return
        const current = draftRef.current
        const scopeSnapshot = typeof settingsScope.getSnapshot === 'function'
          ? settingsScope.getSnapshot()
          : snapshot
        if (scopeSnapshot?.writable !== true) return
        const parsed = parseDraft(current)
        if (parsed.error) {
          setMessage({ kind: 'error', text: parsed.error })
          return
        }
        const savedNow = toSaved(scopeSnapshot.value)
        const ops = []
        for (const field of FIELDS) {
          const key = field.key
          if (!sameJson(parsed.values[key], savedNow[key])) {
            ops.push({ op: 'set', path: [key], value: parsed.values[key] })
          }
        }
        if (ops.length === 0) {
          dirtyRef.current = false
          setMessage(null)
          return
        }
        savingRef.current = true
        setSaving(true)
        setMessage({ kind: 'info', text: '正在保存…' })
        try {
          const accepted = await settingsScope.mutate(ops)
          if (accepted) {
            if (draftRef.current === current) {
              dirtyRef.current = false
              setMessage({ kind: 'ok', text: '已保存并生效。' })
            } else {
              // 保存期间又有新改动：保持 dirty，结束后自动再存一次。
              setMessage(null)
            }
          } else {
            setMessage({ kind: 'error', text: '保存失败：宿主拒绝了这次写入（请检查字段取值）。' })
          }
        } catch (error) {
          setMessage({ kind: 'error', text: `保存失败：${error instanceof Error ? error.message : String(error)}` })
        } finally {
          savingRef.current = false
          setSaving(false)
        }
      }, [settingsScope, snapshot])

      useEffect(() => {
        if (!dirtyRef.current || writable !== true || saving) return undefined
        const timer = setTimeout(() => { void flushSave() }, 300)
        return () => clearTimeout(timer)
      }, [draft, writable, saving, flushSave])

      if (snapshot.status === 'loading' && snapshot.value === undefined) {
        return h('div', { style: styles.notice }, '正在读取豆包 CLI 的配置…')
      }
      if (snapshot.status === 'unavailable' && snapshot.value === undefined) {
        return h('div', { style: styles.notice }, '当前 DSH 尚未暴露「豆包 CLI」的设置命名空间。请确认插件已启用并重启 DSH 后再打开此页面。')
      }

      const restoreDefaults = () => {
        updateDraft(toDraft(DEFAULTS))
      }

      return h('div', { style: styles.page },
        h('div', { style: styles.header },
          h('h3', { style: styles.title }, '豆包 CLI'),
          h('p', { style: styles.desc }, '把豆包接入 DSH：默认「代理模式」通过本机已登录的 doubao CLI 调用（模型目录来自 doubao model list --json）；也可在「连接模式」切到「直连模式」，优先复用本机豆包 CLI 的登录态（未登录时在下方扫码登录），直接请求豆包大模型接口。以下修改即时保存并生效，无需重启。'),
        ),
        h(StatusBar, { refreshKey: statusEpoch, modeOverride: draft.mode === 'direct' ? 'direct' : 'proxy' }),
        h(DirectLoginPanel, { mode: draft.mode === 'direct' ? 'direct' : 'proxy', onChanged: () => setStatusEpoch(value => value + 1) }),
        !writable ? h('div', { style: styles.notice }, '当前 profile 为只读，无法保存配置修改。') : null,
        GROUPS.map(group => h('div', { key: group.id, style: styles.group },
          h('div', null,
            h('div', { style: styles.groupTitle }, group.title),
            h('div', { style: styles.groupDesc }, group.description),
          ),
          FIELDS.filter(field => field.group === group.id).map((field, index) => h(FieldRow, {
            key: field.key,
            field,
            value: draft[field.key],
            disabled: !writable,
            first: index === 0,
            onChange: updateField,
          })),
        )),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: Object.assign({}, styles.buttonGhost, !writable ? styles.buttonDisabled : null),
            disabled: !writable,
            onClick: restoreDefaults,
          }, '恢复默认值'),
          message !== null ? h('span', {
            style: Object.assign({}, styles.message, {
              color: message.kind === 'error' ? palette.error : message.kind === 'ok' ? palette.ok : palette.tertiary,
            }),
          }, message.text) : null,
        ),
      )
    }

    /** 从一组已提供的命名空间里选出本插件的设置命名空间。 */
    function pickNamespace(served) {
      const exact = SETTINGS_NAMESPACE_CANDIDATES.find(candidate => served.has(candidate))
      if (exact !== undefined) return exact
      for (const candidate of served) {
        if (/doubao[-_]?cli/i.test(candidate)) return candidate
      }
      return undefined
    }

    /**
     * 懒绑定设置的入口组件。
     *
     * `configForms` 等客户端服务可能晚于本插件 apply 才注册，而渲染器会缓存
     * slot entry 的 inject 结果，所以在 apply 时拿一次服务并不可靠。这里在组件
     * 挂载后自己解析：先轮询等待 configForms 出现，再用它的 whileServed 跟踪
     * 本插件的设置命名空间是否已被 Host 提供；拿到 ConfigForm 后才渲染表单。
     */
    function DoubaoConfigSection(props) {
      const getForms = props && props.getForms
      const [scope, setScope] = useState(undefined)
      const [phase, setPhase] = useState('binding')
      const [detail, setDetail] = useState('')
      const [formsReady, setFormsReady] = useState(false)

      useEffect(() => {
        let cancelled = false
        let timer
        let offWhile
        let offScope

        const bind = () => {
          if (cancelled) return
          let forms
          try {
            forms = typeof getForms === 'function' ? getForms() : undefined
          } catch (error) {
            setDetail(error instanceof Error ? error.message : String(error))
            forms = undefined
          }
          if (forms === undefined || forms === null || typeof forms.get !== 'function') {
            setPhase('waiting-service')
            timer = setTimeout(bind, 400)
            return
          }
          setFormsReady(true)
          if (typeof forms.whileServed === 'function') {
            try {
              offWhile = forms.whileServed(SETTINGS_NAMESPACE_CANDIDATES, (served) => {
                if (cancelled) return undefined
                const ns = pickNamespace(served)
                if (ns === undefined) {
                  setPhase('waiting-namespace')
                  setDetail([...served].join(', '))
                  setScope(undefined)
                  return () => { if (!cancelled) setScope(undefined) }
                }
                setScope(forms.get(ns))
                setPhase('ready')
                return () => { if (!cancelled) setScope(undefined) }
              })
            } catch (error) {
              setDetail(error instanceof Error ? error.message : String(error))
              setPhase('waiting-service')
              timer = setTimeout(bind, 400)
            }
            return
          }
          // 旧宿主没有 whileServed：直接按候选命名空间取 form，由表单自身状态判断。
          setScope(forms.get(SETTINGS_NAMESPACE_CANDIDATES[0]))
          setPhase('ready')
        }

        bind()
        return () => {
          cancelled = true
          if (timer !== undefined) clearTimeout(timer)
          if (typeof offWhile === 'function') { try { offWhile() } catch { /* 忽略 */ } }
          if (typeof offScope === 'function') { try { offScope() } catch { /* 忽略 */ } }
        }
      }, [getForms])

      if (phase === 'ready' && scope !== undefined && scope !== null) {
        return h(SettingsForm, { settingsScope: scope })
      }

      let notice
      if (phase === 'waiting-namespace') {
        notice = '设置服务已就绪，但还没有提供「豆包 CLI」的设置命名空间'
          + (formsReady ? '' : '')
          + '。请确认插件在「插件」页处于启用状态并且 Host 半区加载成功（看是否有 [doubao-cli] 日志或模型选择器里是否出现「豆包 CLI」分组），然后重启 DSH；若仍不行，请把下面的已服务命名空间发给开发者诊断。'
      } else if (phase === 'waiting-service') {
        notice = '设置服务尚未就绪（还没有拿到 configForms）。页面会每 0.4 秒自动重试，一般稍候即可；若一直如此，请确认 DSH 设置服务已正常加载。'
      } else {
        notice = '正在读取豆包 CLI 的配置…'
      }

      return h('div', { style: styles.page },
        h('div', { style: styles.header },
          h('h3', { style: styles.title }, '豆包 CLI'),
        ),
        h('div', { style: styles.notice }, notice),
        detail !== '' ? h('div', { style: Object.assign({}, styles.notice, { marginTop: '-8px', fontSize: '12px', fontFamily: 'ui-monospace, Menlo, monospace' }) }, `调试信息：${detail}`) : null,
      )
    }

    const name = CLIENT_NAME
    const inject = ['slots']

    function apply(ctx) {
      try {
        // 输入框右侧、模型选择框旁边的积分角标（list 插槽，共享不抢占）。
        const composerHandle = ctx.slots.inject('conversation.input.right', () => {
          try {
            return ctx.slots.register({
              name: 'conversation.input.right',
              id: 'dsh-connect-doubao-cli-composer-credit',
              order: 6,
              inject: () => ({}),
            }, ComposerCreditGate)
          } catch (error) {
            console.error('[dsh-connect-doubao-cli] composer credit slot failed to register (host provider unaffected):', error)
            return () => {}
          }
        })
        ctx.effect(() => () => {
          if (typeof composerHandle === 'function') {
            try { composerHandle() } catch { /* 忽略 */ }
          }
        }, 'dsh-connect-doubao-cli: composer credit slot')
        // 不在这里捕获 configForms：客户端服务可能晚于本插件 apply 才出现，
        // 交给 DoubaoConfigSection 在挂载时通过 getForms() 动态解析。
        const getForms = () => (typeof ctx.get === 'function' ? ctx.get('configForms') : undefined)
        const handle = ctx.slots.inject('settings.section', () => {
          try {
            return ctx.slots.register({
              name: 'settings.section',
              id: SECTION_ID,
              order: 36,
              label: () => '豆包 CLI',
              inject: () => ({ getForms }),
            }, DoubaoConfigSection)
          } catch (error) {
            console.error('[dsh-connect-doubao-cli] settings section registration failed:', error)
            return () => {}
          }
        })
        ctx.effect(() => () => {
          if (typeof handle === 'function') {
            try { handle() } catch { /* 忽略单个注销失败 */ }
          }
        }, 'dsh-connect-doubao-cli: settings section')
      } catch (error) {
        console.error('[dsh-connect-doubao-cli] client setup failed (host provider unaffected):', error)
      }
    }

    exports.name = name
    exports.inject = inject
    exports.apply = apply
    // 供单测直接挂载表单组件；宿主只消费 name/inject/apply。
    exports.SettingsForm = SettingsForm
    exports.ModelListField = ModelListField
    exports.StatusBar = StatusBar
    exports.DirectLoginPanel = DirectLoginPanel
    exports.ComposerCreditGate = ComposerCreditGate
    exports.ComposerCreditChip = ComposerCreditChip
    return module.exports
  },
})