/**
 * dsh-connect-doubao-cli 插件入口。
 *
 * 把本机豆包 CLI（doubao）注册成 DeepSeek Harness 的一个 LLM 供应商：
 * 模型目录来自 `doubao model list --json`，每次模型调用落到一次 `doubao -p`
 * 非交互任务，因此直接复用 CLI 的登录态与账号额度。
 *
 * 配置通过导出的 schemastery `Config` 暴露给 DSH 设置服务（所有字段都是
 * volatile），设置页修改后经 `loader/volatile-update` 通知并按需热更新。
 *
 * @module dsh-connect-doubao-cli
 */

import { Config, DEFAULT_CONFIG, normalizeConfig, settingsNamespaceOf } from './config.js'
import { ROUTE_PREFIX, createRouteHandler } from './routes.js'
import { DoubaoCliService } from './service.js'

/** 插件名，也是配置里的 bundle 名。 */
export const name = 'dsh-connect-doubao-cli'

/** 需要 llm 服务就绪后才 apply；tools 用于 ACP 通道把 DSH 工具注入豆包（可选）；settings 在 apply 内接入。 */
export const inject = ['llm']

/**
 * 插件入口。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {Record<string, unknown>} [rawConfig] - Loader 传入的配置（volatile 字段是活引用）。
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger ?? console
  const warned = new Set()
  const warn = (message) => {
    if (warned.has(message)) return
    warned.add(message)
    logger.warn?.(`[doubao-cli] ${message}`)
  }
  const getConfig = () => normalizeConfig(rawConfig, warn)
  const service = new DoubaoCliService(ctx, getConfig, logger)

  ctx.effect(() => {
    service.start()
    return () => service.stop()
  })

  // 设置页写入的是 volatile 字段：宿主只发事件而不重载插件，由这里做热更新。
  if (typeof ctx.on === 'function') {
    ctx.on('loader/volatile-update', () => {
      try {
        service.onConfigChanged()
      } catch (error) {
        warn(`应用配置更新失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // tools 是可选服务：ACP 通道需要它把 DSH 工具集注入豆包（stream-json 通道不需要）。
  // 用 ctx.inject 等待它激活，拿到后注入 service；缺失时 ACP 调用退化为无 DSH 工具。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (tctx) => {
      tctx.effect(() => {
        if (tctx.tools !== undefined) service.setToolsService(tctx.tools)
      })
    })
  }

  // settings 是可选服务：有它时显式声明自动设置页策略（auto 默认即 true），
  // 并保留设置命名空间给设置页读取。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (sctx) => {
      const settings = sctx.settings
      if (settings === undefined || typeof settings.configure !== 'function') return
      try {
        sctx.effect(() => settings.configure({ auto: true }, ctx.fiber))
      } catch (error) {
        warn(`settings.configure 失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  // 诊断路由：webServer 往往晚于插件就绪，用 ctx.inject 等它激活；没有也不影响模型调用。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => {
      sub.effect(() => sub.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: createRouteHandler(service),
      }))
    })
  } else if (typeof ctx.get === 'function' && ctx.get('webServer') !== undefined) {
    const webServer = ctx.get('webServer')
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: createRouteHandler(service),
    }))
  }
}

export { Config, DEFAULT_CONFIG, settingsNamespaceOf }