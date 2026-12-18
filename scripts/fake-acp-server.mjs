#!/usr/bin/env node
// 假 ACP 服务：用于单测 openAcpSession，不消耗额度。
// 作为 doubao 的替身通过 command 参数注入；忽略传入的 acp serve 参数。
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
    if (m.method === 'initialize') {
      send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentInfo: { name: 'fake', version: '0' }, agentCapabilities: {} } })
    } else if (m.method === 'session/new') {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess-1' } })
    } else if (m.method === 'session/load') {
      if (m.params?.sessionId === 'stale') {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -1, message: 'session not found' } })
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId } })
      }
    } else if (m.method === 'session/prompt') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'x', status: 'in_progress', content: [] } } })
      send({ jsonrpc: '2.0', method: 'session/request_permission', id: 9001, params: {} })
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    } else if (m.method === 'session/request_permission') {
      send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: 'allow_always' } } })
    }
  }
})
