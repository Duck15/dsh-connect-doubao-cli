/**
 * 单元测试：校验 Client 半区模块的包装格式、设置页插槽注册与懒绑定逻辑。
 * 用 vm 提供最小的 window 与 React 钩子桩，不启动浏览器。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const CLIENT_SOURCE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 极简 React 钩子运行器：支持 useState / useEffect / useCallback / useRef / useSyncExternalStore。 */
function createReactHarness() {
  const hooks = []
  const callbackSlots = []
  const effectSlots = []
  const cleanups = []
  let hookIndex = 0
  let pendingEffects = []
  let root = null

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      const setState = (value) => {
        const next = typeof value === 'function' ? value(hooks[index]) : value
        if (Object.is(next, hooks[index])) return
        hooks[index] = next
        rerender()
      }
      return [hooks[index], setState]
    },
    useEffect(fn, deps) {
      const index = hookIndex++
      const prev = effectSlots[index]
      const changed = prev === undefined || deps === undefined || deps.length !== prev.deps.length
        || deps.some((dep, i) => !Object.is(dep, prev.deps[i]))
      if (changed) pendingEffects.push({ index, fn, deps })
    },
    useCallback(fn, deps) {
      const index = hookIndex++
      const prev = callbackSlots[index]
      if (prev !== undefined && deps !== undefined && prev.deps !== undefined
        && prev.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, prev.deps[i]))) {
        return prev.fn
      }
      callbackSlots[index] = { fn, deps }
      return fn
    },
    useRef(initial) {
      const index = hookIndex++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      hookIndex++
      return getSnapshot()
    },
  }

  const rerender = () => {
    if (root === null) return
    hookIndex = 0
    pendingEffects = []
    const tree = root.component(root.props)
    root.tree = tree
    for (const effect of pendingEffects) {
      const prev = effectSlots[effect.index]
      if (prev?.cleanup !== undefined) {
        try { prev.cleanup() } catch { /* 忽略 */ }
      }
      const slot = { deps: effect.deps, cleanup: undefined }
      effectSlots[effect.index] = slot
      const cleanup = effect.fn()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
    return tree
  }

  const mount = (component, props) => {
    root = { component, props }
    rerender()
    return root
  }

  const unmount = () => {
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup() } catch { /* 忽略 */ }
    }
    root = null
  }

  return { React, mount, unmount, getTree: () => root?.tree }
}

function loadClientModule(React, fetchImpl) {
  let definition
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    console,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: fetchImpl ?? (async () => ({ ok: false })),
    globalThis: {},
  }
  vm.runInNewContext(CLIENT_SOURCE, sandbox)
  assert.ok(definition, 'client.js 必须调用 window.__ModuleLoader__.load')
  assert.equal(definition.id, 'dsh-connect-doubao-cli')
  return definition.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.children ?? [])
}

function createScope() {
  return {
    getSnapshot: () => ({
      status: 'ready',
      value: { timeoutSeconds: 120, includeSystemPrompt: false },
      base: {},
      user: {},
      revision: 1,
      writable: true,
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
}

function createForms(scope) {
  const bound = []
  return {
    bound,
    whileServed(namespaces, callback) {
      bound.push([...namespaces])
      const off = callback(new Set(['include:dsh-connect-doubao-cli']))
      return () => {
        if (typeof off === 'function') off()
      }
    },
    get(ns) {
      assert.equal(ns, 'include:dsh-connect-doubao-cli')
      return scope
    },
  }
}

test('client 模块注册 settings.section「豆包 CLI」，并动态解析 configForms', () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  assert.equal(mod.name, 'dsh-connect-doubao-cli-client')
  assert.deepEqual([...mod.inject], ['slots'])
  assert.equal(typeof mod.apply, 'function')

  const registered = []
  let forms
  const ctx = {
    get(name) {
      return name === 'configForms' ? forms : undefined
    },
    slots: {
      inject(slot, callback) {
        return callback()
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    effect(fn) {
      const off = fn()
      assert.equal(typeof off, 'function')
    },
  }
  mod.apply(ctx)
  assert.equal(registered.length, 2)
  const composer = registered.find(entry => entry.options.name === 'conversation.input.right')
  assert.ok(composer, '应注册 conversation.input.right 积分插槽')
  const { options, component } = registered.find(entry => entry.options.name === 'settings.section')
  assert.equal(options.name, 'settings.section')
  assert.equal(options.id, 'dsh-connect-doubao-cli')
  assert.equal(options.label(), '豆包 CLI')

  const injected = options.inject()
  assert.equal(injected.getForms(), undefined)
  const scope = createScope()
  forms = createForms(scope)
  assert.equal(injected.getForms(), forms)
  assert.equal(typeof component, 'function')
})

test('设置页在 configForms 晚到时会自动重试并渲染表单', async () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  let forms
  const registered = []
  const ctx = {
    get(name) { return name === 'configForms' ? forms : undefined },
    slots: {
      inject(_slot, callback) { return callback() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    effect(fn) { fn() },
  }
  mod.apply(ctx)
  const section = registered.find(entry => entry.options.name === 'settings.section')
  assert.ok(section, '应注册 settings.section 插槽')

  harness.mount(section.component, section.options.inject())
  assert.match(textOf(harness.getTree()), /设置服务尚未就绪/)

  const scope = createScope()
  forms = createForms(scope)
  await new Promise(resolve => setTimeout(resolve, 550))

  const tree = harness.getTree()
  assert.equal(typeof tree.type, 'function')
  assert.equal(tree.props.settingsScope, scope)
  harness.unmount()
})

test('拿到 settingsScope 后表单渲染全部配置分组与当前值', () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const scope = createScope()
  harness.mount(mod.SettingsForm, { settingsScope: scope })
  const tree = harness.getTree()
  const text = textOf(tree)
  assert.match(text, /基本设置/)
  assert.match(text, /调用参数/)
  assert.match(text, /模型目录/)
  assert.match(text, /即时保存并生效/)
  assert.match(text, /恢复默认值/)
  const hasSaveButton = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(hasSaveButton)
    if (node.type === 'button' && (node.children ?? []).some(child => child === '保存')) return true
    return (node.children ?? []).some(hasSaveButton)
  }
  assert.equal(hasSaveButton(tree), false, '不应再渲染保存按钮')
  const json = JSON.stringify(tree, (key, value) => typeof value === 'function' ? '[fn]' : value)
  assert.equal(json.includes('单次任务超时（秒）'), true)
  assert.equal(json.includes('发送 DSH 系统提示词'), true)
  assert.equal(json.includes('显示文字思考'), true)
  assert.equal(json.includes('展示名称'), false)
  assert.equal(json.includes('供应商 ID'), false)
  assert.equal(json.includes('模型列表'), true)
  assert.match(json, /"value":"120"/)
  harness.unmount()
})

test('模型列表按 status 返回的模型渲染勾选框，取消勾选写入 hiddenModelIds', async () => {
  const harness = createReactHarness()
  const fetchCalls = []
  const fetchImpl = async (url, init) => {
    fetchCalls.push({ url, method: init?.method })
    return {
      ok: true,
      json: async () => ({
        allModels: [
          { id: '9', name: 'Auto', isDefault: true, hidden: false },
          { id: 'm1', name: '测试模型', isDefault: false, hidden: true },
        ],
      }),
    }
  }
  const mod = loadClientModule(harness.React, fetchImpl)
  let nextValue
  harness.mount(mod.ModelListField, { value: 'm1', disabled: false, onChange: value => { nextValue = value } })
  await new Promise(resolve => setTimeout(resolve, 10))
  const tree = harness.getTree()
  const text = textOf(tree)
  assert.match(text, /共 2 个模型，已显示 1 个/)
  assert.match(text, /Auto/)
  assert.match(text, /测试模型/)
  assert.match(text, /已隐藏/)
  assert.equal(fetchCalls[0].method, 'GET')

  const checkboxes = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.type === 'input' && node.props?.type === 'checkbox') checkboxes.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  assert.equal(checkboxes.length, 2)
  assert.equal(checkboxes[0].props.checked, true)
  assert.equal(checkboxes[1].props.checked, false)
  // 取消勾选 Auto → hiddenModelIds 应包含原有 m1 和新增的 9
  checkboxes[0].props.onChange({ target: { checked: false } })
  assert.equal(nextValue, 'm1, 9')
  // 重新勾选测试模型 → 从隐藏列表移除 m1
  checkboxes[1].props.onChange({ target: { checked: true } })
  assert.equal(nextValue, '')
  harness.unmount()
})

test('设置页修改模型列表后自动防抖保存 hiddenModelIds 数组（无需点保存按钮）', async () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const mutations = []
  const scope = createScope()
  scope.mutate = async (ops) => { mutations.push(ops); return true }
  harness.mount(mod.SettingsForm, { settingsScope: scope })
  const findNode = (predicate) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const item of node) { const hit = walk(item); if (hit) return hit }
        return undefined
      }
      if (predicate(node)) return node
      for (const child of node.children ?? []) { const hit = walk(child); if (hit) return hit }
      return undefined
    }
    return walk(harness.getTree())
  }
  const fieldRow = findNode(node => node.props?.field?.key === 'hiddenModelIds')
  assert.ok(fieldRow, '应渲染 hiddenModelIds 字段行')
  fieldRow.props.onChange('hiddenModelIds', '9')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(mutations.length, 0, '防抖期间不应立即写入')
  await new Promise(resolve => setTimeout(resolve, 400))
  assert.equal(mutations.length, 1)
  assert.equal(JSON.stringify(mutations[0]), JSON.stringify([{ op: 'set', path: ['hiddenModelIds'], value: ['9'] }]))
  assert.match(textOf(harness.getTree()), /已保存并生效/)
  harness.unmount()
})

test('设置页连续修改同一字段只保存最后一次，恢复默认值也即时保存', async () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const mutations = []
  const scope = createScope()
  scope.mutate = async (ops) => { mutations.push(ops); return true }
  harness.mount(mod.SettingsForm, { settingsScope: scope })
  const findNode = (predicate) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) {
        for (const item of node) { const hit = walk(item); if (hit) return hit }
        return undefined
      }
      if (predicate(node)) return node
      for (const child of node.children ?? []) { const hit = walk(child); if (hit) return hit }
      return undefined
    }
    return walk(harness.getTree())
  }
  const row = findNode(node => node.props?.field?.key === 'timeoutSeconds')
  assert.ok(row, '应渲染 timeoutSeconds 字段行')
  row.props.onChange('timeoutSeconds', '200')
  row.props.onChange('timeoutSeconds', '300')
  await new Promise(resolve => setTimeout(resolve, 420))
  assert.equal(mutations.length, 1, '连续修改应防抖合并为一次写入')
  assert.equal(JSON.stringify(mutations[0]), JSON.stringify([{ op: 'set', path: ['timeoutSeconds'], value: 300 }]))

  const restoreButton = findNode(node => node.type === 'button' && (node.children ?? []).some(child => child === '恢复默认值'))
  assert.ok(restoreButton, '应有恢复默认值按钮')
  restoreButton.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 420))
  assert.equal(mutations.length, 2, '恢复默认值应自动触发保存')
  const ops = mutations[1]
  assert.ok(ops.some(op => op.path[0] === 'timeoutSeconds' && op.value === 900))
  harness.unmount()
})

test('命名空间尚未被 Host 提供时显示诊断信息而不是崩溃', async () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const scope = createScope()
  const forms = {
    whileServed(_namespaces, callback) {
      const off = callback(new Set(['some-other-plugin']))
      return () => { if (typeof off === 'function') off() }
    },
    get() { return scope },
  }
  const registered = []
  const ctx = {
    get(name) { return name === 'configForms' ? forms : undefined },
    slots: {
      inject(_slot, callback) { return callback() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    effect(fn) { fn() },
  }
  mod.apply(ctx)
  const section = registered.find(entry => entry.options.name === 'settings.section')
  assert.ok(section, '应注册 settings.section 插槽')
  harness.mount(section.component, section.options.inject())
  const text = textOf(harness.getTree())
  assert.match(text, /还没有提供「豆包 CLI」的设置命名空间/)
  assert.match(text, /some-other-plugin/)
  harness.unmount()
})

test('apply 在 conversation.input.right 注册积分角标插槽', () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const registered = []
  const ctx = {
    get() { return undefined },
    slots: {
      inject(_slot, callback) { return callback() },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    effect(fn) { fn() },
  }
  mod.apply(ctx)
  const composer = registered.find(entry => entry.options.name === 'conversation.input.right')
  assert.ok(composer, '应注册 conversation.input.right 插槽')
  assert.equal(composer.options.id, 'dsh-connect-doubao-cli-composer-credit')
  assert.equal(composer.component, mod.ComposerCreditGate)
})

test('积分角标：会话模型属于豆包 CLI 时显示积分', async () => {
  const harness = createReactHarness()
  const fetchImpl = async (url) => {
    assert.match(url, /\/plugin\/dsh-connect-doubao-cli\/status/)
    return { ok: true, json: async () => ({ credit: { amount: 400, updatedAt: new Date().toISOString(), refreshing: false, error: '' } }) }
  }
  const mod = loadClientModule(harness.React, fetchImpl)
  const projection = { next: { provider: 'doubao-cli' }, lastUsed: { provider: 'doubao-cli' } }
  // 门控命中：返回角标组件元素
  harness.mount(mod.ComposerCreditGate, { useProjection: () => projection })
  const gateTree = harness.getTree()
  assert.equal(gateTree.type, mod.ComposerCreditChip)
  harness.unmount()
  // 角标本体：挂载后拉取 /status 并显示积分
  harness.mount(mod.ComposerCreditChip, null)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.match(textOf(harness.getTree()), /积分 400/)
  harness.unmount()
})

test('积分角标：其它供应商或无数据时不渲染', () => {
  const harness = createReactHarness()
  const mod = loadClientModule(harness.React)
  const other = { next: { provider: 'dsh-connect-workbuddy' } }
  harness.mount(mod.ComposerCreditGate, { useProjection: () => other })
  assert.equal(textOf(harness.getTree()), '')
  const none = { next: { provider: 'doubao-cli' } }
  harness.mount(mod.ComposerCreditGate, { useProjection: () => none })
  assert.equal(textOf(harness.getTree()), '')
  // -vision 双路由映射回源路由
  const vision = { lastUsed: { provider: 'doubao-cli-vision' } }
  harness.mount(mod.ComposerCreditGate, { useProjection: () => vision })
  assert.equal(textOf(harness.getTree()), '')
  harness.unmount()
})

test('设置页状态栏展示积分并提供「刷新积分」按钮', async () => {
  const harness = createReactHarness()
  const posts = []
  const fetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET'
    if (method === 'POST') {
      posts.push(String(url))
      return {
        ok: true,
        json: async () => ({ ok: true, credit: { amount: 400, updatedAt: new Date().toISOString(), refreshing: false, error: '' } }),
      }
    }
    return { ok: true, json: async () => ({ ok: true, cli: { command: 'doubao', installed: true, loggedIn: true, version: '2.40.2' }, modelCount: 2, credit: { amount: 300, updatedAt: null, refreshing: false, error: '' } }) }
  }
  const mod = loadClientModule(harness.React, fetchImpl)
  harness.mount(mod.StatusBar, null)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.match(textOf(harness.getTree()), /积分 300/)

  const findButton = (label) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) { for (const item of node) { const hit = walk(item); if (hit) return hit } return undefined }
      if (node.type === 'button' && (node.children ?? []).some(child => child === label)) return node
      for (const child of node.children ?? []) { const hit = walk(child); if (hit) return hit }
      return undefined
    }
    return walk(harness.getTree())
  }
  const refreshButton = findButton('刷新积分')
  assert.ok(refreshButton, '应有「刷新积分」按钮')
  await refreshButton.props.onClick()
  assert.equal(posts.length, 1)
  assert.match(posts[0], /\/plugin\/dsh-connect-doubao-cli\/credit/)
  assert.match(textOf(harness.getTree()), /积分 400/)
  harness.unmount()
})

test('设置页状态栏按直连模式展示模式与直连登录状态', async () => {
  const harness = createReactHarness()
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      ok: true,
      mode: 'direct',
      cli: { command: 'doubao', installed: false, loggedIn: false, version: '' },
      direct: { loggedIn: true, source: '直连登录', savedAt: new Date().toISOString(), error: '' },
      modelCount: 5,
      credit: { amount: 300, updatedAt: null, refreshing: false, error: '' },
    }),
  })
  const mod = loadClientModule(harness.React, fetchImpl)
  harness.mount(mod.StatusBar, { modeOverride: 'direct' })
  await new Promise(resolve => setTimeout(resolve, 10))
  const text = textOf(harness.getTree())
  assert.match(text, /模式：直连/)
  assert.match(text, /直连登录：已登录（直连登录）/)
  assert.match(text, /5 个模型/)
  harness.unmount()
})

test('直连登录面板：扫码登录、展示二维码并轮询到确认登录', async () => {
  const harness = createReactHarness()
  let loggedIn = false
  let changed = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)
    if (url.includes('/direct/status')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          loggedIn,
          source: loggedIn ? '直连登录' : '',
          savedAt: loggedIn ? new Date().toISOString() : '',
          message: loggedIn ? '已通过扫码登录豆包网页账号' : '直连模式尚未登录',
          error: '',
          modelCount: 0,
        }),
      }
    }
    if (url.includes('/direct/login/start')) {
      return {
        ok: true,
        json: async () => ({ ok: true, loginId: 'login_1', qrDataUrl: 'data:image/png;base64,AAAA', expiresAt: '', status: 'waiting_scan', message: '请使用豆包 App（或飞书 App）扫码并确认登录' }),
      }
    }
    if (url.includes('/direct/login/poll')) {
      loggedIn = true
      return { ok: true, json: async () => ({ ok: true, loginId: 'login_1', status: 'confirmed', loggedIn: true, message: '登录成功' }) }
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, error: '未知路由' }) }
  }
  const mod = loadClientModule(harness.React, fetchImpl)
  harness.mount(mod.DirectLoginPanel, { mode: 'direct', onChanged: () => { changed += 1 } })
  await new Promise(resolve => setTimeout(resolve, 10))
  let text = textOf(harness.getTree())
  assert.match(text, /直连登录（直连模式）/)
  assert.match(text, /未登录/)
  assert.match(text, /扫码登录/)

  const findButton = (label) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) { for (const item of node) { const hit = walk(item); if (hit) return hit } return undefined }
      if (node.type === 'button' && (node.children ?? []).some(child => child === label)) return node
      for (const child of node.children ?? []) { const hit = walk(child); if (hit) return hit }
      return undefined
    }
    return walk(harness.getTree())
  }
  const loginButton = findButton('扫码登录')
  assert.ok(loginButton, '应有「扫码登录」按钮')
  await loginButton.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  let hasQr = false
  const walkTree = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walkTree); return }
    if (node.type === 'img' && node.props?.src === 'data:image/png;base64,AAAA') hasQr = true
    ;(node.children ?? []).forEach(walkTree)
  }
  walkTree(harness.getTree())
  assert.equal(hasQr, true, '应展示登录二维码图片')
  assert.ok(calls.some(line => line.startsWith('POST ') && line.includes('/direct/login/start')))

  // 等待面板按 1500ms 间隔轮询到 confirmed
  await new Promise(resolve => setTimeout(resolve, 1650))
  text = textOf(harness.getTree())
  assert.ok(calls.some(line => line.startsWith('POST ') && line.includes('/direct/login/poll')))
  assert.match(text, /已登录/)
  assert.match(text, /登录成功/)
  assert.equal(changed, 1)
  harness.unmount()
})

test('直连登录面板：扫码返回 2046 时展示身份验证，发送并提交短信验证码后完成登录', async () => {
  const harness = createReactHarness()
  let loggedIn = false
  let changed = 0
  let pollCount = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push({ method, url, body: init?.body })
    if (url.includes('/direct/status')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          loggedIn,
          source: loggedIn ? '直连登录' : '',
          savedAt: '',
          message: loggedIn ? '已通过扫码登录豆包网页账号' : '直连模式尚未登录',
          error: '',
          modelCount: 0,
        }),
      }
    }
    if (url.includes('/direct/login/start')) {
      return {
        ok: true,
        json: async () => ({ ok: true, loginId: 'login_mfa', qrDataUrl: 'data:image/png;base64,AAAA', expiresAt: '', status: 'waiting_scan', message: '请扫码' }),
      }
    }
    if (url.includes('/direct/login/poll')) {
      pollCount += 1
      return {
        ok: true,
        json: async () => ({
          ok: true,
          loginId: 'login_mfa',
          status: 'verification_required',
          loggedIn: false,
          errorCode: 2046,
          message: '为保证账号安全，暂不支持此操作',
          verification: {
            mobile: '176******56',
            smsAvailable: true,
            ways: [{ way: 'mobile_sms_verify', label: '短信验证码验证' }, { way: 'pwd_verify', label: '密码验证' }],
          },
        }),
      }
    }
    if (url.includes('/direct/login/send-code')) {
      return { ok: true, json: async () => ({ ok: true, loginId: 'login_mfa', status: 'verification_required', codeSent: true, mobile: '176******56', message: '验证码已发送至 176******56' }) }
    }
    if (url.includes('/direct/login/verify-code')) {
      loggedIn = true
      return { ok: true, json: async () => ({ ok: true, loginId: 'login_mfa', status: 'confirmed', loggedIn: true, message: '登录成功' }) }
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, error: '未知路由' }) }
  }
  const mod = loadClientModule(harness.React, fetchImpl)
  harness.mount(mod.DirectLoginPanel, { mode: 'direct', onChanged: () => { changed += 1 } })
  await new Promise(resolve => setTimeout(resolve, 10))

  const findNode = (predicate) => {
    const walk = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return undefined
      if (Array.isArray(node)) { for (const item of node) { const hit = walk(item); if (hit) return hit } return undefined }
      if (predicate(node)) return node
      for (const child of node.children ?? []) { const hit = walk(child); if (hit) return hit }
      return undefined
    }
    return walk(harness.getTree())
  }
  const findButton = (label) => findNode(node => node.type === 'button' && (node.children ?? []).some(child => child === label))

  await findButton('扫码登录').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 1650))
  let text = textOf(harness.getTree())
  assert.equal(pollCount, 1)
  assert.match(text, /账号身份验证/)
  assert.match(text, /176\*{6}56/)

  await findButton('发送验证码').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  text = textOf(harness.getTree())
  assert.match(text, /验证码已发送至 176\*{6}56/)
  const sendCall = calls.find(call => call.url.includes('/direct/login/send-code'))
  assert.ok(sendCall)
  assert.deepEqual(JSON.parse(sendCall.body), { loginId: 'login_mfa' })

  const input = findNode(node => node.type === 'input')
  assert.ok(input, '应有验证码输入框')
  input.props.onChange({ target: { value: '123456' } })
  await new Promise(resolve => setTimeout(resolve, 10))
  const submitButton = findButton('提交验证')
  assert.ok(submitButton, '应有「提交验证」按钮')
  assert.equal(submitButton.props.disabled, false)
  await submitButton.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  text = textOf(harness.getTree())
  assert.match(text, /登录成功/)
  const verifyCall = calls.find(call => call.url.includes('/direct/login/verify-code'))
  assert.deepEqual(JSON.parse(verifyCall.body), { loginId: 'login_mfa', code: '123456' })
  assert.equal(changed, 1)
  harness.unmount()
})
