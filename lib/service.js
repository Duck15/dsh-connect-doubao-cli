/**
 * 插件服务：持有实时配置读取器、CLI 客户端、模型目录缓存、会话绑定与适配器注册。
 *
 * 配置在运行时是活引用（volatile），所以服务不缓存静态配置对象：每次需要时
 * 通过 getConfig() 读取最新值；设置页改动后由 entry 的 loader/volatile-update
 * 回调触发 onConfigChanged()，按需重新注册供应商、刷新模型目录。
 *
 * @module dsh-connect-doubao-cli/service
 */

import { createCheckin } from './checkin.js'
import { createCredit } from './credit.js'
import { settingsNamespaceOf } from './config.js'
import { createDoubaoCliAdapter } from './adapter.js'
import { createCliClient } from './cli.js'
import { createAcpRunner } from './acp-runner.js'
import { createAcpNativeRunner } from './acp-native-runner.js'
import { createDirectAuth } from './direct-auth.js'
import { createDirectClient } from './direct-api.js'

export class DoubaoCliService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
   * @param {() => import('./config.js').DEFAULT_CONFIG} getConfig - 读取归一化后的当前配置。
   * @param {{ info: Function, warn: Function }} logger - 日志。
   */
  constructor(ctx, getConfig, logger) {
    this.ctx = ctx
    this.getConfig = getConfig
    this.logger = logger
    this.settingsNs = settingsNamespaceOf(ctx)
    this.client = createCliClient({ getConfig, log: logger })

    /** 经过 hiddenModelIds 过滤后、暴露给 DSH 的模型。 */
    this.models = []
    /** CLI 返回的完整模型列表。 */
    this.rawModels = []
    this.loadedAt = 0
    /** @type {Promise<void> | undefined} */
    this.loading = undefined
    this.probeState = { installed: false, version: '', loggedIn: false, message: '尚未探测', checkedAt: '' }
    this.lastError = ''
    /** @type {import('@deepseek-ai/dsh-llm').AdapterRegistrationHandle | undefined} */
    this.registration = undefined
    this.registeredProviderId = ''
    /** @type {(() => void) | undefined} */
    this.directoryRegistration = undefined
    this.directoryProviderId = ''
    /** @type {(() => void) | undefined} */
    this.discoveryRegistration = undefined
    /** @type {NodeJS.Timeout | undefined} */
    this.refreshTimer = undefined
    /** @type {import('./config.js').DEFAULT_CONFIG | undefined} */
    this.lastConfig = undefined
    this.started = false

    /** 直连登录态 Cookie 解析器（CLI 登录态 / 直连扫码落盘），供签到与积分复用。 */
    const resolveDirectCookie = () => this.directAuth?.resolveCookie?.() ?? ''
    /** 每日自动签到调度（与模型供应商开关无关，独立运行）。 */
    this.checkin = createCheckin({ getConfig, log: logger, resolveDirectCookie })
    /** 账号积分读取（优先复用当日签到结果，必要时用无头浏览器 dry-run 读取）。 */
    this.credit = createCredit({ getConfig, log: logger, resolveDirectCookie })

    // ACP 运行器：把 DSH 工具运行时（ctx.tools）包装成可注入豆包的工具桥接。
    // toolsService 由插件入口通过可选 ctx.inject(['tools']) 注入（见 index.js）。
    /** @type {any} */
    this.toolsService = undefined
    this.acpRunner = createAcpRunner({
      getConfig,
      getToolsService: () => this.toolsService,
      log: logger,
    })
    // 直连模式原生工具桥接：用常驻 ACP Task 宿主托管 localConnectors，
    // 把 Task 模型的原生工具调用桥接成 DSH 原生 tool-call（由 DSH 审批/执行）。
    this.nativeToolRunner = createAcpNativeRunner({
      getConfig,
      getToolsService: () => this.toolsService,
      log: logger,
    })

    // 直连模式：优先复用本机豆包 CLI 登录态（未登录时按 CLI 协议扫码登录），直接请求豆包大模型接口。
    this.directAuth = createDirectAuth({ getConfig, log: logger })
    /** 直连模型目录/调用最近一次错误（与 status().lastError 配合展示）。 */
    this.directError = ''
    this.directClient = createDirectClient({
      auth: this.directAuth,
      getConfig,
      findModel: modelId => this.findModel(modelId),
      log: logger,
    })

    this.adapter = createDoubaoCliAdapter({
      getConfig,
      getModels: () => this.models,
      findModel: modelId => this.findModel(modelId),
      ensureModels: force => this.ensureModels(force),
      getStatus: () => this.status(),
      client: this.client,
      acpRunner: this.acpRunner,
      directRunner: this.directClient,
      nativeToolRunner: this.nativeToolRunner,
      getDisplayName: () => this.getConfig().displayName,
      warn: message => this.logger.warn(`[doubao-cli] ${message}`),
    })
  }

  /** 由插件入口在 ctx.tools 可用时注入 DSH 工具运行时。 */
  setToolsService(toolsService) {
    this.toolsService = toolsService
  }

  /** 读取当前配置。 */
  config() {
    return this.getConfig()
  }

  /** 注册适配器、可配置供应商目录与模型发现（探测异步进行，不阻塞插件加载）。 */
  start() {
    this.started = true
    this.lastConfig = this.config()
    this.syncRegistrations()
    this.checkin.start()
    this.credit.start()
    if (this.registration !== undefined) {
      void this.ensureModels().catch((error) => {
        this.logger.warn(`[doubao-cli] 首次加载模型目录失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  /** 卸载时注销全部注册并清理定时器。 */
  stop() {
    this.started = false
    this.checkin.stop()
    this.credit.stop()
    try { this.nativeToolRunner?.dispose?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 关闭原生工具桥接失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (this.refreshTimer !== undefined) {
      clearTimeout(this.refreshTimer)
      this.refreshTimer = undefined
    }
    try { this.registration?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 注销适配器失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.registration = undefined
    this.registeredProviderId = ''
    try { this.directoryRegistration?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 注销供应商目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.directoryRegistration = undefined
    this.directoryProviderId = ''
    try { this.discoveryRegistration?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 注销模型发现失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.discoveryRegistration = undefined
  }

  /** 根据当前配置同步适配器、可配置供应商目录与模型发现注册。 */
  syncRegistrations() {
    const config = this.config()

    if (!config.enableProvider) {
      if (this.registration !== undefined) {
        this.logger.info('[doubao-cli] enableProvider=false，已注销模型供应商')
      }
      this.disposeAdapter()
      this.disposeDirectory()
      this.models = []
      this.rawModels = []
      this.loadedAt = 0
      return
    }

    // 适配器：providerId 变了要按新路由重新注册；描述名等由适配器实时读取配置。
    if (this.registration !== undefined && this.registeredProviderId !== config.providerId) {
      this.disposeAdapter()
    }
    if (this.registration === undefined) {
      try {
        this.registration = this.ctx.llm.registerAdapter([config.providerId], this.adapter)
        this.registeredProviderId = config.providerId
        this.lastError = ''
        this.logger.info(`[doubao-cli] 已注册模型供应商「${config.providerId}」（${config.displayName}）`)
      } catch (error) {
        this.lastError = `注册模型供应商失败：${error instanceof Error ? error.message : String(error)}`
        this.logger.warn(`[doubao-cli] ${this.lastError}`)
      }
    }

    // 目录：让设置页的模型页能识别这个 provider 由本插件的设置命名空间配置。
    if (typeof this.ctx.llm.registerConfigurableProviders === 'function') {
      if (this.directoryRegistration !== undefined && this.directoryProviderId !== config.providerId) {
        this.disposeDirectory()
      }
      if (this.directoryRegistration === undefined) {
        try {
          this.directoryRegistration = this.ctx.llm.registerConfigurableProviders([{
            provider: config.providerId,
            displayName: config.displayName,
            settingsNs: this.settingsNs,
            settingsPath: [],
            declared: false,
          }])
          this.directoryProviderId = config.providerId
        } catch (error) {
          this.logger.warn(`[doubao-cli] 注册可配置供应商目录失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    // 模型发现：按设置命名空间注册一次，回调内实时读取当前配置。
    if (this.discoveryRegistration === undefined && typeof this.ctx.llm.registerModelDiscovery === 'function') {
      try {
        this.discoveryRegistration = this.ctx.llm.registerModelDiscovery(this.settingsNs, async (request, signal) => {
          return this.discoverModels(request, signal)
        })
      } catch (error) {
        this.logger.warn(`[doubao-cli] 注册模型发现失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  disposeAdapter() {
    try { this.registration?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 注销适配器失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.registration = undefined
    this.registeredProviderId = ''
  }

  disposeDirectory() {
    try { this.directoryRegistration?.() } catch (error) {
      this.logger.warn(`[doubao-cli] 注销供应商目录失败：${error instanceof Error ? error.message : String(error)}`)
    }
    this.directoryRegistration = undefined
    this.directoryProviderId = ''
  }

  /**
   * 设置页写入配置后由 loader/volatile-update 回调触发。
   * 与模型目录/连接方式相关的字段变化时重新加载目录，其余字段在下次调用时实时生效。
   */
  onConfigChanged() {
    if (!this.started) return
    const previous = this.lastConfig
    const next = this.config()
    this.lastConfig = next
    this.syncRegistrations()
    this.checkin.invalidateCookie()
    this.checkin.reschedule()
    if (!next.enableProvider || this.registration === undefined) return

    const catalogChanged = previous === undefined
      || previous.mode !== next.mode
      || previous.cliPath !== next.cliPath
      || previous.checkinCookie !== next.checkinCookie
      || previous.hiddenModelIds.join('\n') !== next.hiddenModelIds.join('\n')
    if (previous !== undefined && (previous.mode !== next.mode || previous.checkinCookie !== next.checkinCookie)) {
      this.directAuth.invalidate()
    }
    if (catalogChanged) {
      this.scheduleRefresh(150)
    }
  }

  /** 合并短时间内的多次刷新请求。 */
  scheduleRefresh(delayMs = 150) {
    if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer)
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined
      if (!this.started || !this.config().enableProvider) return
      void this.ensureModels(true).catch((error) => {
        this.logger.warn(`[doubao-cli] 配置更新后刷新模型目录失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }, delayMs)
    this.refreshTimer.unref?.()
  }

  /**
   * 模型发现回调：返回当前启用的模型目录。
   * @param {{ provider?: string }} [request] - DSH 的发现请求。
   * @param {AbortSignal} [signal] - 取消信号。
   */
  async discoverModels(request, signal) {
    const config = this.config()
    if (!config.enableProvider) return []
    const provider = request?.provider
    if (typeof provider === 'string' && provider !== '' && provider !== config.providerId) return []
    if (signal?.aborted) return []
    // 走模型目录缓存（有效期 modelRefreshMinutes）：DSH 频繁触发模型发现时不重复请求 brief_list，避免触发服务端限流。
    await this.ensureModels(false).catch(() => {})
    return this.models.map(model => ({
      id: model.id,
      name: model.name,
      contextWindow: config.defaultContextWindow,
      maxTokens: config.defaultMaxTokens,
      inputModalities: ['text'],
    }))
  }

  /**
   * 找到模型条目：先按 id，再按名称（忽略大小写）。
   * @param {string} modelId - 模型 id 或名称。
   */
  findModel(modelId) {
    if (typeof modelId !== 'string' || modelId === '') return undefined
    const byId = this.models.find(model => model.id === modelId)
    if (byId !== undefined) return byId
    const lower = modelId.toLowerCase()
    const byName = this.models.find(model => model.name.toLowerCase() === lower)
    if (byName !== undefined) return byName
    return this.rawModels.find(model => model.id === modelId || model.name.toLowerCase() === lower)
  }

  /**
   * 加载/刷新模型目录。有缓存且未过期时直接返回。
   * @param {boolean} [force] - 忽略缓存有效期。
   */
  async ensureModels(force = false) {
    const config = this.config()
    if (!config.enableProvider) return
    if (this.loading !== undefined) return this.loading
    const fresh = this.models.length > 0
      && Date.now() - this.loadedAt < config.modelRefreshMinutes * 60_000
    if (!force && fresh) return
    this.loading = this.loadModels()
      .finally(() => { this.loading = undefined })
    return this.loading
  }

  /** 应用模型目录（按 hiddenModelIds 过滤），返回暴露给 DSH 的模型列表。 */
  applyModels(models) {
    this.rawModels = models
    const config = this.config()
    const hidden = new Set(config.hiddenModelIds.map(item => item.toLowerCase()))
    const visible = hidden.size === 0
      ? models
      : models.filter(model => !hidden.has(model.id.toLowerCase()) && !hidden.has(model.name.toLowerCase()))
    this.models = visible
    this.loadedAt = Date.now()
    return visible
  }

  async loadModels() {
    if (this.config().mode === 'direct') return this.loadDirectModels()
    const probe = await this.client.probe()
    this.probeState = probe
    if (!probe.installed) {
      this.lastError = probe.message
      this.logger.warn(`[doubao-cli] ${probe.message}`)
      return
    }
    if (!probe.loggedIn) {
      this.lastError = probe.message
      this.logger.warn(`[doubao-cli] ${probe.message}`)
      return
    }
    const { models, error } = await this.client.fetchModels()
    if (error !== '') {
      this.lastError = error
      this.logger.warn(`[doubao-cli] 拉取模型目录失败：${error}`)
      return
    }
    const visible = this.applyModels(models)
    this.lastError = ''
    this.logger.info(`[doubao-cli] 已加载 ${visible.length} 个模型（CLI 版本 ${probe.version || '未知'}）`)
  }

  /** 直连模式下尝试用 CLI 的模型目录兜底（CLI 已安装且已登录时）。 */
  async fallbackCliModels() {
    try {
      const probe = await this.client.probe()
      this.probeState = probe
      if (!probe.installed || !probe.loggedIn) return false
      const { models, error } = await this.client.fetchModels()
      if (error !== '' || models.length === 0) return false
      this.applyModels(models)
      return true
    } catch {
      return false
    }
  }

  /** 直连模式：用豆包网页登录态拉取模型目录；失败时回退到 CLI 目录（如有）。 */
  async loadDirectModels() {
    const cookie = await this.directAuth.resolveCookie()
    if (cookie === '') {
      this.directError = ''
      const fallback = await this.fallbackCliModels()
      this.lastError = this.directAuth.status().message
      this.logger.warn(`[doubao-cli] ${this.lastError}${fallback ? '（模型目录已回退到 CLI）' : ''}`)
      return
    }
    const { models, error } = await this.directClient.fetchModels(cookie)
    if (error === '') {
      this.directError = ''
      const visible = this.applyModels(models)
      this.lastError = ''
      this.logger.info(`[doubao-cli] 直连模式已加载 ${visible.length} 个模型`)
      return
    }
    this.directError = error
    this.lastError = error
    this.logger.warn(`[doubao-cli] 直连模型目录拉取失败：${error}`)
    if (await this.fallbackCliModels()) {
      this.logger.info('[doubao-cli] 直连模型目录不可用，已回退使用 CLI 模型目录')
    }
  }

  /** 手动立即签到一轮（设置页「立即签到」按钮）。 */
  runCheckin() {
    return this.checkin.runNow('manual')
  }

  /** 手动刷新积分（设置页/输入框旁的积分显示）。 */
  refreshCredit() {
    return this.credit.refresh(true)
  }

  /** 直连登录状态快照（设置页「直连登录」面板与状态栏使用）。 */
  directStatus() {
    return {
      ...this.directAuth.status(),
      error: this.directError || '',
      modelCount: this.models.length,
    }
  }

  /** 开始一次直连扫码登录，返回二维码。 */
  startDirectLogin() {
    return this.directAuth.startLogin()
  }

  /** 轮询直连扫码登录状态；确认成功后清空目录缓存并异步刷新模型目录。 */
  async pollDirectLogin(loginId) {
    return this.afterDirectLoginResult(await this.directAuth.pollLogin(loginId))
  }

  /** MFA：发送短信验证码。 */
  async sendDirectLoginCode(loginId) {
    return this.directAuth.sendLoginCode(loginId)
  }

  /** MFA：提交短信验证码；验证通过并确认登录后刷新模型目录。 */
  async verifyDirectLoginCode(loginId, code) {
    return this.afterDirectLoginResult(await this.directAuth.verifyLoginCode(loginId, code))
  }

  /** 直连登录确认后清空目录缓存并异步刷新模型目录。 */
  afterDirectLoginResult(result) {
    if (result?.status === 'confirmed') {
      this.checkin.invalidateCookie()
      this.directError = ''
      this.loadedAt = 0
      this.models = []
      this.rawModels = []
      void this.ensureModels(true).catch((error) => {
        this.logger.warn(`[doubao-cli] 直连登录后刷新模型目录失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return result
  }

  /** 退出直连登录并刷新目录（未登录时目录会回退到 CLI 或清空）。 */
  async directLogout() {
    await this.directAuth.logout()
    this.checkin.invalidateCookie()
    this.directError = ''
    this.loadedAt = 0
    this.models = []
    this.rawModels = []
    void this.ensureModels(true).catch((error) => {
      this.logger.warn(`[doubao-cli] 退出直连登录后刷新模型目录失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return this.directStatus()
  }

  /** 设置页「测试直连」：用当前默认模型发一条极短消息，验证直连接口与登录态。 */
  async runDirectTest(modelId, { timeoutMs = 45_000 } = {}) {
    await this.ensureModels(false).catch(() => {})
    const requested = typeof modelId === 'string' && modelId !== '' ? this.findModel(modelId) : undefined
    const entry = requested
      ?? this.models.find(item => item.isDefault === true)
      ?? this.models.find(item => item.available !== false)
      ?? this.models[0]
    if (entry === undefined || entry.id === '') {
      return {
        ok: false,
        text: '',
        thought: '',
        error: this.lastError || this.directAuth.status().message || '没有可用模型，请先登录并刷新模型目录',
        code: 'NO_MODEL',
        model: '',
        elapsedMs: 0,
      }
    }
    const started = Date.now()
    let text = ''
    let thought = ''
    const outcome = await this.directClient.runTask({
      prompt: '只回复两个字：OK',
      model: entry.id,
      modelEntry: entry,
      timeoutMs,
      onText: delta => { text += delta },
      onThought: delta => { thought += delta },
    })
    return {
      ok: outcome.ok === true,
      text: text || (outcome.ok === true ? outcome.text : '') || '',
      thought,
      error: outcome.ok === true ? '' : (outcome.errors?.[0] || '直连测试失败'),
      code: outcome.code || '',
      model: entry.id,
      elapsedMs: Date.now() - started,
    }
  }

  /** CLI 返回的全部模型（带 hidden 标记），供设置页的模型列表勾选使用。 */
  statusModels(hiddenIds) {
    const hiddenSet = new Set((hiddenIds ?? []).map(item => String(item).toLowerCase()))
    return this.rawModels.map(model => ({
      id: model.id,
      name: model.name,
      efforts: model.efforts,
      defaultEffort: model.defaultEffort ?? null,
      isDefault: model.isDefault === true,
      hidden: hiddenSet.has(model.id.toLowerCase()) || hiddenSet.has(model.name.toLowerCase()),
    }))
  }

  /** 状态快照，供 HTTP 路由与诊断使用。 */
  status() {
    const config = this.config()
    return {
      ok: config.enableProvider && this.registration !== undefined,
      enabled: config.enableProvider,
      providerId: config.providerId,
      displayName: config.displayName,
      providerRegistered: this.registration !== undefined,
      settingsNs: this.settingsNs,
      mode: config.mode,
      cli: {
        command: this.client.command(),
        installed: this.probeState.installed,
        version: this.probeState.version,
        loggedIn: this.probeState.loggedIn,
        message: this.probeState.message,
        checkedAt: this.probeState.checkedAt,
      },
      direct: this.directStatus(),
      config: {
        mode: config.mode,
        cliPath: config.cliPath,
        workspace: config.workspace,
        permissionMode: config.permissionMode,
        timeoutSeconds: config.timeoutSeconds,
        concurrency: config.concurrency,
        effort: config.effort,
        hiddenModelIds: config.hiddenModelIds,
        modelRefreshMinutes: config.modelRefreshMinutes,
        defaultContextWindow: config.defaultContextWindow,
        defaultMaxTokens: config.defaultMaxTokens,
        maxPromptChars: config.maxPromptChars,
        includeSystemPrompt: config.includeSystemPrompt,
        thinkingNarration: config.thinkingNarration,
        extraArgs: config.extraArgs,
        transport: config.transport,
        toolBridgeEnabled: config.toolBridgeEnabled,
        toolWhitelist: config.toolWhitelist,
        checkinEnabled: config.checkinEnabled,
        checkinHour: config.checkinHour,
        checkinMinute: config.checkinMinute,
      },
      checkin: this.checkin.snapshot(),
      credit: this.credit.snapshot(),
      workspace: config.workspace || process.cwd(),
      modelCount: this.models.length,
      models: this.models.map(model => ({ id: model.id, name: model.name, efforts: model.efforts, defaultEffort: model.defaultEffort ?? null, isDefault: model.isDefault === true })),
      allModels: this.statusModels(config.hiddenModelIds),
      lastError: this.lastError,
      loadedAt: this.loadedAt > 0 ? new Date(this.loadedAt).toISOString() : null,
    }
  }
}