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
import { ConversationStore, defaultConversationsFile } from './conversation-store.js'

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

    /** @type {ConversationStore | undefined} */
    this.store = undefined
    this.storePath = ''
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

    const storeFacade = {
      get: key => this.currentStore().get(key),
      set: (key, conversationId) => this.currentStore().set(key, conversationId),
      delete: key => this.currentStore().delete(key),
    }

    /** 每日自动签到调度（与模型供应商开关无关，独立运行）。 */
    this.checkin = createCheckin({ getConfig, log: logger })
    /** 账号积分读取（优先复用当日签到结果，必要时用无头浏览器 dry-run 读取）。 */
    this.credit = createCredit({ getConfig, log: logger })

    // ACP 运行器：把 DSH 工具运行时（ctx.tools）包装成可注入豆包的工具桥接。
    // toolsService 由插件入口通过可选 ctx.inject(['tools']) 注入（见 index.js）。
    /** @type {any} */
    this.toolsService = undefined
    this.acpRunner = createAcpRunner({
      getConfig,
      getToolsService: () => this.toolsService,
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
      store: storeFacade,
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

  /** 当前生效的会话绑定文件；配置改了 conversationsFile 会自动切换。 */
  currentStore() {
    const file = this.config().conversationsFile !== '' ? this.config().conversationsFile : defaultConversationsFile()
    if (this.store === undefined || this.storePath !== file) {
      this.storePath = file
      this.store = new ConversationStore(file, {
        warn: message => this.logger.warn(`[doubao-cli] ${message}`),
      })
    }
    return this.store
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
    this.checkin.reschedule()
    if (!next.enableProvider || this.registration === undefined) return

    const catalogChanged = previous === undefined
      || previous.cliPath !== next.cliPath
      || previous.hiddenModelIds.join('\n') !== next.hiddenModelIds.join('\n')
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
    await this.ensureModels(true).catch(() => {})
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

  async loadModels() {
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
    this.rawModels = models
    const config = this.config()
    const hidden = new Set(config.hiddenModelIds.map(item => item.toLowerCase()))
    const visible = hidden.size === 0
      ? models
      : models.filter(model => !hidden.has(model.id.toLowerCase()) && !hidden.has(model.name.toLowerCase()))
    this.models = visible
    this.loadedAt = Date.now()
    this.lastError = ''
    this.logger.info(`[doubao-cli] 已加载 ${visible.length} 个模型（CLI 版本 ${probe.version || '未知'}）`)
  }

  /** 手动立即签到一轮（设置页「立即签到」按钮）。 */
  runCheckin() {
    return this.checkin.runNow('manual')
  }

  /** 手动刷新积分（设置页/输入框旁的积分显示）。 */
  refreshCredit() {
    return this.credit.refresh(true)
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
      cli: {
        command: this.client.command(),
        installed: this.probeState.installed,
        version: this.probeState.version,
        loggedIn: this.probeState.loggedIn,
        message: this.probeState.message,
        checkedAt: this.probeState.checkedAt,
      },
      config: {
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
        conversationMode: config.conversationMode,
        conversationsFile: config.conversationsFile,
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