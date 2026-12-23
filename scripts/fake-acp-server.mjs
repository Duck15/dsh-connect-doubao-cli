#!/usr/bin/env node
// 假 ACP 服务：用于单测 openAcpSession，不消耗额度。
// 作为 doubao 的替身通过 command 参数注入；设置环境变量 FAKE_ACP_LOG 时，
// 把启动 argv 与收到的请求逐行写入该文件，便于断言模型/推理强度是否传给了 CLI。
import { appendFileSync } from 'node:fs'

const logFile = process.env.FAKE_ACP_LOG ?? ''
const log = (entry) => {
  if (logFile !== '') appendFileSync(logFile, `${JSON.stringify(entry)}\n`)
}
log({ type: 'argv', argv: process.argv.slice(2) })

process.stdin.setEncoding('utf8')
let buf = ''
const send = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
process.stdin.on('data', (c) => {
  buf += c
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (!line) continue
    let m
    try { m = JSON.parse(line) } catch { continue }
    log({ type: 'request', method: m.method, params: m.params })
    if (m.method === 'initialize') {
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '0' }, agentCapabilities: {} } })
    } else if (m.method === 'session/new') {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-1' } })
    } else if (m.method === 'session/set_model') {
      if (m.params?.modelId === 'unknown-model') {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown model.' } })
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: {} })
      }
    } else if (m.method === 'session/set_config_option') {
      if (m.params?.configId === 'effort' && m.params?.value === 'ultra') {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown configuration.' } })
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [] } })
      }
    } else if (m.method === 'session/prompt') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先想想' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'x', status: 'in_progress', content: [] } } })
      if (process.env.FAKE_ACP_USAGE === '1') {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'usage_update', used: 13050, size: 300000 } } })
      }
      send({ jsonrpc: '2.0', method: 'session/request_permission', id: 9001, params: {} })
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    } else if (m.method === 'session/request_permission') {
      send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } })
    }
  }
})