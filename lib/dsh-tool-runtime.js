/**
 * DSH 工具运行时适配器：把 `ctx.tools` 包装成工具桥接需要的单一执行接口。
 *
 * 这是 task 2.4 的「探明并封装 DSH 工具运行时调用入口」产物。入口来源：
 *   - 工具清单：ctx.tools.getAll(scope) → ToolDefinition[]（含 name/description/schema）
 *   - 执行：ctx.tools.execute({ calls, signal }) → ToolBatchResult
 *   - 审批：ctx.tools.execute 内部经 tools/pre-execute 与 DSH 审批链处理；
 *     ACP 侧 permissionMode 是第一道闸（见 acp-client 的 onPermissionRequest）。
 *
 * 「与」语义：ACP 侧放行 + DSH 侧 execute 成功 = 执行；任一侧拒绝则不执行。
 * 本适配器不绕过 ctx.tools.execute 的审批链，所有调用都经过它。
 *
 * @module dsh-connect-doubao-cli/dsh-tool-runtime
 */

/**
 * 从 ctx.tools 读取工具 schema。兼容不同版本的返回形态。
 * @param {any} toolsService
 * @returns {Array<{ name: string, description: string, parameters: object }>}
 */
export function collectToolSchemas(toolsService) {
  if (toolsService === null || typeof toolsService !== 'object') return []
  let defs = []
  try {
    if (typeof toolsService.getAll === 'function') defs = toolsService.getAll()
    else if (typeof toolsService.list === 'function') defs = toolsService.list()
  } catch {
    return []
  }
  if (!Array.isArray(defs)) return []
  const out = []
  for (const def of defs) {
    if (def === null || typeof def !== 'object') continue
    const name = typeof def.name === 'string' ? def.name : ''
    if (name === '') continue
    const description = typeof def.description === 'string' ? def.description : ''
    const parameters = extractParameters(def)
    out.push({ name, description, parameters })
  }
  return out
}

/** 提取工具参数 schema（不同 DSL 字段名不同）。 */
function extractParameters(def) {
  const candidates = [
    def.parameters,
    def.schema,
    def.inputSchema,
    def.input_schema,
    def.parametersSchema,
  ]
  for (const candidate of candidates) {
    if (candidate !== null && typeof candidate === 'object') {
      // 某些定义把 JSON Schema 包在 { type:'object', properties:{...} } 或更外层。
      if (candidate.type === 'object' || candidate.properties !== undefined) return candidate
      if (candidate.jsonSchema !== undefined && typeof candidate.jsonSchema === 'object') return candidate.jsonSchema
    }
  }
  return { type: 'object', properties: {} }
}

/**
 * 创建执行回调：接收 (name, args)，调用 ctx.tools.execute 并返回归一化结果。
 *
 * @param {any} toolsService - ctx.tools 服务。
 * @param {{
 *   signal?: AbortSignal,
 *   getTools?: () => Array<{ name: string }>,
 *   log?: { warn?: Function },
 * }} [options]
 * @returns {(name: string, args: object) => Promise<{ content: any[], isError: boolean }>}
 */
export function createDshToolExecutor(toolsService, options = {}) {
  // 绑定 this：DSH 的 logger 方法依赖 this，解构后裸调会抛 "this is not a function"。
  const warn = typeof options.log?.warn === 'function' ? options.log.warn.bind(options.log) : () => {}
  let callSeq = 0

  return async function executeTool(name, args) {
    if (toolsService === null || typeof toolsService !== 'object' || typeof toolsService.execute !== 'function') {
      return { content: [{ type: 'text', text: 'Error: DSH 工具运行时不可用' }], isError: true }
    }
    const callId = `dsh-doubao-${Date.now()}-${++callSeq}`
    const block = { type: 'tool-call', id: callId, name, arguments: JSON.stringify(args ?? {}) }
    try {
      const result = await toolsService.execute({
        calls: [block],
        signal: options.signal ?? new AbortController().signal,
      })
      const first = Array.isArray(result?.results) ? result.results[0] : undefined
      if (first === undefined) {
        return { content: [{ type: 'text', text: 'Error: 工具执行未返回结果' }], isError: true }
      }
      const execution = first.result
      const content = Array.isArray(execution?.content) ? execution.content : []
      return {
        content: content.length > 0 ? content : [{ type: 'text', text: execution?.isError ? '工具执行失败' : '' }],
        isError: execution?.isError === true,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`DSH 工具 ${name} 执行失败：${message}`)
      return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
    }
  }
}
