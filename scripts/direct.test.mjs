/**
 * 直连模式单元测试：登录流程（mock fetch）、Cookie 落盘与解析、模型目录解析、
 * /chat/completion 请求体构造、SSE 流式解析（思考块 / 正文 / 错误）与配置归一化。
 * 全程使用 mock fetch，不访问网络、不消耗额度。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { computeAidSign, createDirectAuth, saixEncode, signPassportParams } from '../lib/direct-auth.js'
import { buildCliSessionEntropy, loadCliSession, parseCliAuthStatus, parseCliSession } from '../lib/cli-session.js'
import {
  buildCompletionPayload,
  createDirectClient,
  createStreamParser,
  effortFromNumber,
  effortToNumber,
  formatDirectError,
  parseActionBarModels,
  parseRetryAfterMs,
  parseSseBlock,
} from '../lib/direct-api.js'
import { DEFAULT_CONFIG, MODES, normalizeConfig } from '../lib/config.js'
import { createDoubaoCliAdapter, buildDirectToolInstructions, createDirectToolStream, flattenMessages, parseDirectToolCalls } from '../lib/adapter.js'
import { ROUTE_PREFIX, createRouteHandler } from '../lib/routes.js'
import { DoubaoCliService } from '../lib/service.js'

const jsonResponse = (payload, init = {}) => new Response(JSON.stringify(payload), {
  status: 200,
  ...init,
  headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
})

/** 把若干 SSE 事件拼成流式 Response，按很小分片返回以覆盖跨分片缓冲。 */
function sseResponse(blocks) {
  const body = blocks.map(block => `event: ${block.event}\ndata: ${JSON.stringify(block.data)}\n\n`).join('')
  const bytes = new TextEncoder().encode(body)
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 11) controller.enqueue(bytes.slice(i, i + 11))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
}

test('配置：连接模式默认 proxy，可切 direct，非法值回落并告警', () => {
  assert.equal(DEFAULT_CONFIG.mode, 'proxy')
  assert.deepEqual([...MODES], ['proxy', 'direct'])
  assert.equal(normalizeConfig({}).mode, 'proxy')
  assert.equal(normalizeConfig({ mode: 'direct' }).mode, 'direct')
  const warnings = []
  assert.equal(normalizeConfig({ mode: 'native' }, message => warnings.push(message)).mode, 'proxy')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /mode/)
})

test('推理强度与接口数字档位互转', () => {
  assert.equal(effortToNumber('low'), 3)
  assert.equal(effortToNumber('medium'), 4)
  assert.equal(effortToNumber('high'), 5)
  assert.equal(effortToNumber('xhigh'), 6)
  assert.equal(effortToNumber('max'), 7)
  assert.equal(effortToNumber('bogus'), undefined)
  assert.equal(effortFromNumber(3), 'low')
  assert.equal(effortFromNumber(7), 'max')
  assert.equal(effortFromNumber(0), undefined)
  assert.equal(effortFromNumber(8), undefined)
})

test('parseActionBarModels：解析菜单 v2 模型目录（含模型参数、强度与默认模型）', () => {
  const payload = {
    code: 0,
    data: {
      entry_list: [
        { action_type: 10, action_bar_key: 'other' },
        {
          action_type: 11,
          action_bar_key: 'coco_deep_thinking',
          active_switch_conf: {
            switch_type: 1,
            use_menu_conf_v2: true,
            menu_conf_v2: {
              default_select_mode_map: { new_office: { mode_id: '0' }, office: { mode_id: '3' } },
              mode_list: {
                item_list: [
                  { mode_id: '3', agent_mode: 2, support_models: [] },
                  { mode_id: '0', agent_mode: 1, support_models: [{ item_id: 9 }, { model_item_key: 'seed-2-2-preview' }] },
                ],
              },
              model_list: {
                item_list: [
                  {
                    item_id: 9,
                    name: '豆包',
                    reasoning_effort_config: {
                      option_list: [{ level: 3, name: '低' }, { level: 4, name: '中' }, { level: 5, name: '高' }],
                      default_level: 4,
                    },
                  },
                  {
                    item_id: 12,
                    model_item_key: 'seed-2-2-preview',
                    name: '豆包 2.2 Turbo',
                    model_extra_params: { provider_id: 'volc', total_window_size: 262144, flag: true, nested: { a: 1 } },
                    reasoning_effort_config: {
                      option_list: [{ level: 3, name: '低' }, { level: 5, name: '高' }],
                      default_level: 5,
                    },
                    subscribe_config: { need_upgrade: false },
                  },
                ],
              },
              default_model: { model_item_key: 'seed-2-2-preview', item_id: 12 },
            },
          },
        },
      ],
    },
  }
  const models = parseActionBarModels(payload)
  assert.equal(models.length, 2)
  const auto = models.find(model => model.id === '9')
  assert.equal(auto.name, 'Auto')
  assert.deepEqual(auto.efforts, ['low', 'medium', 'high'])
  assert.equal(auto.defaultEffort, 'medium')
  assert.equal(auto.isDefault, false)
  assert.equal(auto.itemId, '9')
  assert.equal(auto.modelItemKey, undefined)
  assert.equal(auto.modeId, '0')
  assert.equal(auto.agentMode, 1)

  const turbo = models.find(model => model.id === 'seed-2-2-preview')
  assert.equal(turbo.name, '豆包 2.2 Turbo')
  assert.deepEqual(turbo.efforts, ['low', 'high'])
  assert.equal(turbo.defaultEffort, 'high')
  assert.equal(turbo.isDefault, true)
  assert.equal(turbo.itemId, '12')
  assert.equal(turbo.modelItemKey, 'seed-2-2-preview')
  assert.deepEqual(turbo.modelExtraParams, { provider_id: 'volc', total_window_size: '262144', flag: 'true' })
  assert.equal(turbo.available, true)
})

test('parseActionBarModels：按官方 CLI 语义取默认模型与记住强度，use_mode_model_list=true 不再按 support_models 过滤', () => {
  const payload = {
    code: 0,
    data: {
      switch_memory_v2: {
        default_select_model_by_mode_id: { 3: { item_id: '9', model_item_key: '9' } },
        default_reasoning_effort: 5,
      },
      entry_list: [{
        action_type: 11,
        action_bar_key: 'coco_deep_thinking',
        active_switch_conf: {
          switch_type: 1,
          use_menu_conf_v2: true,
          menu_conf_v2: {
            default_select_mode_map: { new_office: { mode_id: '3' } },
            use_mode_model_list: true,
            mode_list: {
              item_list: [
                {
                  mode_id: '3',
                  agent_mode: 2,
                  // 故意只列一个不存在的模型：use_mode_model_list=true 时不应再按 support_models 过滤
                  support_models: [{ item_id: 999 }],
                  model_list: {
                    item_list: [
                      {
                        item_id: 9,
                        name: '豆包',
                        reasoning_effort_config: {
                          option_list: [{ level: 3, name: '低' }, { level: 5, name: '高' }],
                          default_level: 4,
                        },
                      },
                      {
                        item_id: 12,
                        model_item_key: 'seed-2-2-preview',
                        name: '豆包 2.2 Turbo',
                        reasoning_effort_config: {
                          option_list: [{ level: 3, name: '低' }, { level: 6, name: '极高' }],
                          default_level: 6,
                        },
                      },
                    ],
                  },
                },
                { mode_id: '0', agent_mode: 1, support_models: [], model_list: { item_list: [] } },
              ],
            },
            model_list: { item_list: [{ item_id: 9 }, { item_id: 12, model_item_key: 'seed-2-2-preview' }] },
          },
        },
      }],
    },
  }
  const models = parseActionBarModels(payload)
  assert.equal(models.length, 2)
  const auto = models.find(model => model.id === '9')
  assert.equal(auto.isDefault, true, '默认模型应来自 switch_memory_v2.default_select_model_by_mode_id[modeId]')
  assert.equal(auto.agentMode, 2)
  assert.deepEqual(auto.efforts, ['low', 'high'])
  assert.equal(auto.defaultEffort, 'high', 'default_level 不在档位时先回落首档，再被记住的 default_reasoning_effort=5 覆盖')
  const turbo = models.find(model => model.id === 'seed-2-2-preview')
  assert.equal(turbo.isDefault, false)
  assert.equal(turbo.defaultEffort, 'xhigh', '记住的强度在当前模型不可选时回落到模型 default_level')
})

test('parseActionBarModels：默认模型回落 mode.default_model，强度无有效 default_level 时取首档', () => {
  const payload = {
    code: 0,
    data: {
      entry_list: [{
        action_type: 11,
        action_bar_key: 'coco_deep_thinking',
        active_switch_conf: {
          switch_type: 1,
          use_menu_conf_v2: true,
          menu_conf_v2: {
            default_select_mode_map: { new_office: { mode_id: '3' } },
            mode_list: {
              item_list: [{
                mode_id: '3',
                agent_mode: 2,
                support_models: [{ item_id: 9 }, { model_item_key: 'seed-2-2-preview' }],
                default_model: { model_item_key: 'seed-2-2-preview' },
              }],
            },
            model_list: {
              item_list: [
                { item_id: 9, name: '豆包', reasoning_effort_config: { option_list: [{ level: 3 }, { level: 4 }] } },
                {
                  item_id: 12,
                  model_item_key: 'seed-2-2-preview',
                  name: '豆包 2.2 Turbo',
                  reasoning_effort_config: { option_list: [{ level: 6 }, { level: 7 }], default_level: 5 },
                },
              ],
            },
          },
        },
      }],
    },
  }
  const models = parseActionBarModels(payload)
  const auto = models.find(model => model.id === '9')
  assert.equal(auto.isDefault, false)
  assert.equal(auto.defaultEffort, 'low', '没有 default_level 时取首档')
  const turbo = models.find(model => model.id === 'seed-2-2-preview')
  assert.equal(turbo.isDefault, true, '回落当前模式的 default_model')
  assert.equal(turbo.defaultEffort, 'xhigh', 'default_level=5 不在 [6,7] 档位里时取首档 6')
  assert.equal(turbo.agentMode, 2)
})

test('buildCompletionPayload：模型、强度与参数写入 option.model_config / aggregate_params / conversation_init_ext', () => {
  const model = {
    id: 'seed-2-2-preview',
    itemId: '12',
    modelItemKey: 'seed-2-2-preview',
    modelExtraParams: { provider_id: 'volc', total_window_size: '262144' },
    modeId: '0',
    agentMode: 1,
  }
  const payload = buildCompletionPayload({
    text: '你好',
    model,
    effort: 'high',
    device: { deviceId: '7000000000000001', fp: 'verify_7000000000000001' },
    now: 1700000000000,
  })
  assert.equal(payload.client_meta.bot_id, '7338286299411103781')
  assert.match(payload.client_meta.local_conversation_id, /^local_/)
  assert.equal(payload.messages.length, 1)
  assert.equal(payload.messages[0].content_block[0].block_type, 10000)
  assert.equal(payload.messages[0].content_block[0].content.text_block.text, '你好')
  const option = payload.option
  assert.equal(option.create_time_ms, 1700000000000)
  assert.equal(option.need_create_conversation, true)
  assert.equal(option.need_deep_think, 12)
  // 直连不能走 Work/Task 模式（agent_mode=1 会启用豆包服务端云沙箱），必须固定 Chat 模式
  assert.equal(option.agent_mode, 2)
  assert.equal(option.model_config.model_item_key, 'seed-2-2-preview')
  assert.equal(option.model_config.reasoning_effort, 5)
  assert.deepEqual(option.model_config.model_extra_params, { provider_id: 'volc', total_window_size: '262144' })
  assert.equal(option.conversation_init_ext.model_item_key, 'seed-2-2-preview')
  assert.equal(option.conversation_init_ext.reasoning_effort, '5')
  assert.equal(option.conversation_init_ext.mode_id, '0')
  assert.equal(option.aggregate_params.model_item_key, 'seed-2-2-preview')
  assert.equal(option.aggregate_params.mode_id, '0')
  assert.equal(option.aggregate_params.agent_mode, '2')
  assert.equal(option.aggregate_params.reasoning_effort, '5')
  assert.equal(option.aggregate_params.provider_id, 'volc')
  assert.equal(payload.ext.use_deep_think, '12')
  assert.equal(payload.ext.fp, 'verify_7000000000000001')

  // 未指定强度：三个位置都不带 reasoning_effort
  const noEffort = buildCompletionPayload({ text: 'hi', model: { id: 'm1' } })
  assert.equal('reasoning_effort' in noEffort.option.model_config, false)
  assert.equal('reasoning_effort' in noEffort.option.conversation_init_ext, false)
  assert.equal(noEffort.option.aggregate_params.reasoning_effort, '')
  assert.equal(noEffort.ext.use_deep_think, '4')
})

test('buildCompletionPayload：Work 模式模型（agentMode=1）强制使用 Chat 模式 agent_mode=2，避免触发豆包服务端云沙箱工具', () => {
  const payload = buildCompletionPayload({
    text: 'hi',
    model: {
      id: 'person-deepseek-v4-1-flash-261017',
      itemId: '10001',
      modelItemKey: 'person-deepseek-v4-1-flash-261017',
      modelExtraParams: { memory_profile: '300k_230', total_window_size: '300000' },
      modeId: '3',
      agentMode: 1,
    },
    effort: 'high',
  })
  assert.equal(payload.option.agent_mode, 2)
  assert.equal(payload.option.aggregate_params.agent_mode, '2')
  assert.equal(payload.option.aggregate_params.mode_id, '3', '仍保留 Work 模式的 mode_id 以获取对应模型能力')
  assert.equal(payload.option.aggregate_params.model_item_key, 'person-deepseek-v4-1-flash-261017')
})

test('createStreamParser：thinking_block 标题变化时回调 onThoughtTitle', () => {
  const titles = []
  const thoughts = []
  const texts = []
  const parser = createStreamParser({
    onText: delta => texts.push(delta),
    onThought: delta => thoughts.push(delta),
    onThoughtTitle: title => titles.push(title),
  })
  const block = (type, content) => `data: ${JSON.stringify({
    patch_op: [{ patch_value: { content_block: [{ block_type: type, content }] } }],
  })}\n\n`
  parser.handleBlock(block(10040, { thinking_block: { streaming_title: '正在思考' } }))
  parser.handleBlock(block(10000, { text_block: { text: '分析一下' } }))
  parser.handleBlock(block(10040, { thinking_block: { finish_title: '明确用户需求' } }))
  parser.handleBlock(block(10000, { text_block: { text: '答案是 42' } }))
  assert.deepEqual(titles, ['正在思考', '明确用户需求'])
  assert.deepEqual(thoughts, ['分析一下'])
  assert.deepEqual(texts, ['答案是 42'])
  const result = parser.finish()
  assert.equal(result.thinkingCount, 2)
})

test('parseSseBlock：解析 event 与多行 data', () => {
  const parsed = parseSseBlock('event: STREAM_MSG\ndata: {"a":1}\ndata: {"b":2}\n\n')
  assert.equal(parsed.event, 'STREAM_MSG')
  assert.equal(parsed.data, '{"a":1}\n{"b":2}')
  assert.equal(parseSseBlock(': keep-alive'), undefined)
})

test('createDirectClient.runTask：真实 SSE 解析思考块与正文，并带上登录 Cookie 与模型参数', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10040, content: {} }] } }] } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: '先想' } } }] } }] } },
      { event: 'CHUNK_DELTA', data: { text: '再想' } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10040, content: {} }] } }] } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: '答' } } }] } }] } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content: JSON.stringify({ text: '案' }) } }] } },
      { event: 'STREAM_MSG', data: { text: '！' } },
    ])
  }
  const auth = {
    resolveCookie: async () => 'sessionid=abc; passport_csrf_token=csrf123',
    deviceParams: () => ({ deviceId: '7000000000000001', webId: '7600000000000000001', fp: 'verify_7000000000000001' }),
  }
  const client = createDirectClient({ auth, fetchImpl, getConfig: () => ({ timeoutSeconds: 30 }), log: { warn() {} } })
  const thoughts = []
  const texts = []
  const outcome = await client.runTask({
    prompt: '你好',
    model: 'seed-2-2-preview',
    modelEntry: {
      id: 'seed-2-2-preview',
      itemId: '12',
      modelItemKey: 'seed-2-2-preview',
      modelExtraParams: { provider_id: 'volc' },
      modeId: '0',
      agentMode: 1,
    },
    effort: 'high',
    onText: delta => texts.push(delta),
    onThought: delta => thoughts.push(delta),
  })
  assert.equal(outcome.ok, true, outcome.errors.join('；'))
  assert.deepEqual(thoughts, ['先想', '再想'])
  assert.deepEqual(texts, ['答', '案', '！'])
  assert.equal(outcome.text, '答案！')

  assert.equal(calls.length, 1)
  const { url, init } = calls[0]
  assert.match(url, /\/chat\/completion\?/)
  assert.match(url, /aid=1072024/)
  assert.match(url, /pkg_type=inhouse_version/)
  assert.match(url, /pc_version=3\.50\.3/)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers.cookie, 'sessionid=abc; passport_csrf_token=csrf123')
  assert.equal(init.headers['x-tt-passport-csrf-token'], undefined)
  assert.equal(init.headers['user-agent'], 'DoubaoCli/3.50.3')
  assert.equal(init.headers['agw-js-conv'], 'str')
  const body = JSON.parse(init.body)
  assert.equal(body.messages[0].content_block[0].content.text_block.text, '你好')
  assert.equal(body.option.model_config.model_item_key, 'seed-2-2-preview')
  assert.equal(body.option.model_config.reasoning_effort, 5)
  assert.equal(body.option.aggregate_params.provider_id, 'volc')
  assert.equal(body.ext.use_deep_think, '12')
})

test('createDirectClient.runTask：登录失效 JSON 响应转成可操作的登录提示', async () => {
  const fetchImpl = async () => jsonResponse({ code: 710012001, msg: '登录已过期，请重新登录', message: 'login invalid' })
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=expired', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, '710012001')
  assert.match(outcome.errors[0], /直连登录已失效/)
  assert.match(outcome.errors[0], /扫码登录/)
})

test('createDirectClient.runTask：SSE gateway-error 事件转成失败结果', async () => {
  const fetchImpl = async () => sseResponse([
    { event: 'gateway-error', data: { code: 710012001, message: '登录已过期' } },
  ])
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=x', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, '710012001')
  assert.match(outcome.errors[0], /gateway-error/)
  assert.match(outcome.errors[0], /扫码登录/)
})

test('createDirectClient.runTask：没有登录 Cookie 时直接返回登录提示', async () => {
  const client = createDirectClient({
    auth: { resolveCookie: async () => '', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl: async () => { throw new Error('不应发起请求') },
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'DIRECT_LOGIN_REQUIRED')
  assert.match(outcome.errors[0], /尚未登录/)
  assert.match(outcome.errors[0], /扫码登录/)
})

test('createDirectClient.runTask：服务端限流（当前服务访问频繁）自动重试后成功', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    if (calls.length === 1) return jsonResponse({ code: 710010801, msg: '当前服务访问频繁，请稍后重试' })
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: 'OK' } } }] } }] } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1, 1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, true, outcome.errors.join('；'))
  assert.equal(outcome.text, 'OK')
  assert.equal(calls.length, 2)
})

test('createDirectClient.runTask：限流重试耗尽后给出限流说明与重试次数', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts += 1
    return jsonResponse({ code: 710010801, msg: '当前服务访问频繁，请稍后重试' })
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1, 1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, '710010801')
  assert.equal(attempts, 3, '首次请求 + 2 次自动重试')
  assert.match(outcome.errors[0], /限流/)
  assert.match(outcome.errors[0], /当前服务访问频繁，请稍后重试/)
  assert.match(outcome.errors[0], /稍等 30 秒–几分钟/)
  assert.match(outcome.errors[0], /其他模型/)
  assert.match(outcome.errors[0], /已自动重试 2 次/)
  assert.equal(formatDirectError(new Error('普通错误')), '普通错误')
})

test('createDirectClient.runTask：已输出内容后遇到限流不再自动重试', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts += 1
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10040, content: {} }] } }] } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: '先想' } } }] } }] } },
      { event: 'gateway-error', data: { code: 710010801, message: '当前服务访问频繁，请稍后重试' } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1, 1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  let thought = ''
  const outcome = await client.runTask({
    prompt: 'hi',
    model: 'm1',
    modelEntry: { id: 'm1' },
    onThought: delta => { thought += delta },
  })
  assert.equal(outcome.ok, false)
  assert.equal(attempts, 1)
  assert.match(outcome.errors[0], /限流/)
})

test('createDirectClient.runTask：官方限流码 710022004 / 710012007 按限流重试，耗尽后给出限流说明', async () => {
  for (const limitCode of [710022004, 710012007]) {
    let attempts = 0
    const fetchImpl = async () => {
      attempts += 1
      if (attempts === 1) return jsonResponse({ code: limitCode, msg: 'capacity exceeded' })
      return sseResponse([
        { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
        { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: 'OK' } } }] } }] } },
      ])
    }
    const client = createDirectClient({
      auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
      fetchImpl,
      rateLimitRetryDelaysMs: [1],
      getConfig: () => ({ timeoutSeconds: 30 }),
      log: { warn() {} },
    })
    const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
    assert.equal(outcome.ok, true, `${limitCode}: ${outcome.errors.join('；')}`)
    assert.equal(attempts, 2, `${limitCode} 应触发 1 次自动重试`)
  }

  let exhausted = 0
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl: async () => {
      exhausted += 1
      return jsonResponse({ code: 710012007, msg: 'capacity exceeded' })
    },
    rateLimitRetryDelaysMs: [1, 1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const failed = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, '710012007')
  assert.equal(exhausted, 3)
  assert.match(failed.errors[0], /限流/)
  assert.match(failed.errors[0], /已自动重试 2 次/)
})

test('createDirectClient.runTask：响应头 x-tt-flow-login / x-tt-agw-login 为 0 时按登录失效处理且不重试', async () => {
  for (const headerName of ['x-tt-flow-login', 'x-tt-agw-login']) {
    let attempts = 0
    const fetchImpl = async () => {
      attempts += 1
      return new Response(`event: STREAM_MSG\ndata: ${JSON.stringify({ text: '不应被读取' })}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', [headerName]: '0' },
      })
    }
    const client = createDirectClient({
      auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
      fetchImpl,
      rateLimitRetryDelaysMs: [1, 1],
      getConfig: () => ({ timeoutSeconds: 30 }),
      log: { warn() {} },
    })
    const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'DIRECT_LOGIN_REQUIRED')
    assert.equal(attempts, 1)
    assert.match(outcome.errors[0], /直连登录已失效/)
    assert.match(outcome.errors[0], /扫码登录/)
  }
})

test('createDirectClient.runTask：HTTP 401 映射为登录失效；fetchModels 响应头标记登录失效时返回登录提示', async () => {
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=expired', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl: async () => new Response('unauthorized', { status: 401, headers: { 'content-type': 'text/plain' } }),
    rateLimitRetryDelaysMs: [1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'DIRECT_LOGIN_REQUIRED')
  assert.match(outcome.errors[0], /HTTP 401/)
  assert.match(outcome.errors[0], /扫码登录/)

  const modelsClient = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=expired', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl: async () => jsonResponse({ code: 0, data: { entry_list: [] } }, { headers: { 'x-tt-agw-login': '0' } }),
    log: { warn() {} },
  })
  const fetched = await modelsClient.fetchModels()
  assert.deepEqual(fetched.models, [])
  assert.match(fetched.error, /直连登录已失效/)
  assert.match(fetched.error, /扫码登录/)
})

test('createDirectClient.runTask：HTTP 429 按限流处理并重试', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts += 1
    if (attempts === 1) return new Response('too many requests', { status: 429, headers: { 'content-type': 'text/plain' } })
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: 'OK' } } }] } }] } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, true, outcome.errors.join('；'))
  assert.equal(attempts, 2)
})

test('parseRetryAfterMs：解析秒数与 HTTP 日期并封顶', () => {
  const withValue = value => new Headers({ 'retry-after': value })
  assert.equal(parseRetryAfterMs(withValue('5'), 0), 5000)
  assert.equal(parseRetryAfterMs(withValue(new Date(10_000).toUTCString()), 4000), 6000)
  assert.equal(parseRetryAfterMs(withValue('999'), 0), 60000)
  assert.equal(parseRetryAfterMs(withValue('not-a-date'), 0), 0)
  assert.equal(parseRetryAfterMs(new Headers(), 0), 0)
})

test('createDirectClient.runTask：限流重试上报进度并遵循响应头 Retry-After', async () => {
  let attempts = 0
  const callTimes = []
  const activities = []
  const fetchImpl = async () => {
    attempts += 1
    callTimes.push(Date.now())
    if (attempts === 1) {
      return new Response('too many requests', { status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '0.08' } })
    }
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: 'OK' } } }] } }] } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1],
    rateLimitCooldownMs: 0,
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({
    prompt: 'hi',
    model: 'm1',
    modelEntry: { id: 'm1' },
    onActivity: activity => activities.push(activity),
  })
  assert.equal(outcome.ok, true, outcome.errors.join('；'))
  assert.equal(attempts, 2)
  assert.ok(callTimes[1] - callTimes[0] >= 60, `应等待 Retry-After 指定的约 80ms，实际 ${callTimes[1] - callTimes[0]}ms`)
  assert.ok(activities.some(item => item.kind === 'progress' && /限流.*自动重试（第 1\/1 次）/.test(item.text)))
})

test('createDirectClient.runTask：限流失败后同一客户端的后续请求先等待冷却', async () => {
  let attempts = 0
  const callTimes = []
  const activities = []
  const fetchImpl = async () => {
    attempts += 1
    callTimes.push(Date.now())
    if (attempts <= 2) return jsonResponse({ code: 710022004, msg: 'rate limited' })
    return sseResponse([
      { event: 'SSE_ACK', data: { ack_client_meta: { conversation_id: '123' } } },
      { event: 'STREAM_MSG', data: { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: 'OK' } } }] } }] } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1],
    rateLimitCooldownMs: 120,
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const first = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(first.ok, false)
  assert.equal(attempts, 2)
  const second = await client.runTask({
    prompt: 'hi',
    model: 'm1',
    modelEntry: { id: 'm1' },
    onActivity: activity => activities.push(activity),
  })
  assert.equal(second.ok, true, second.errors.join('；'))
  assert.equal(attempts, 3)
  assert.ok(callTimes[2] - callTimes[1] >= 80, `后续请求应等待冷却，实际间隔 ${callTimes[2] - callTimes[1]}ms`)
  assert.ok(activities.some(item => item.kind === 'progress' && /限流冷却中/.test(item.text)))
})

test('createDirectClient.runTask：shark_admin 风控验证不按限流重试并给出明确提示', async () => {
  let attempts = 0
  const fetchImpl = async () => {
    attempts += 1
    return sseResponse([
      { event: 'STREAM_ERROR', data: { error_code: 710022004, error_msg: 'rate limited', extra: { decision: JSON.stringify({ code: '10000', from: 'shark_admin', type: 'verify', region: 'cn', subtype: 'semantic_reasoning' }) } } },
    ])
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    rateLimitRetryDelaysMs: [1, 1],
    rateLimitCooldownMs: 0,
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(attempts, 1, '风控验证不是限流，不应自动重试')
  assert.match(outcome.errors[0], /风控验证/)
  assert.match(outcome.errors[0], /shark_admin \/ semantic_reasoning/)
  assert.doesNotMatch(outcome.errors[0], /已自动重试/)
})

test('createDirectClient.runTask：缺少登录 Cookie 时不重试', async () => {
  let attempts = 0
  const client = createDirectClient({
    auth: { resolveCookie: async () => '', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl: async () => { attempts += 1; throw new Error('不应发起请求') },
    rateLimitRetryDelaysMs: [1, 1],
    getConfig: () => ({ timeoutSeconds: 30 }),
    log: { warn() {} },
  })
  const outcome = await client.runTask({ prompt: 'hi', model: 'm1', modelEntry: { id: 'm1' } })
  assert.equal(outcome.ok, false)
  assert.equal(attempts, 0)
})

test('createDirectClient.fetchModels：带 Cookie 请求 brief_list 并解析模型目录', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init })
    return jsonResponse({
      code: 0,
      data: {
        entry_list: [{
          action_type: 11,
          action_bar_key: 'coco_deep_thinking',
          active_switch_conf: {
            switch_type: 1,
            use_menu_conf_v2: true,
            menu_conf_v2: {
              mode_list: { item_list: [{ mode_id: '0', agent_mode: 1, support_models: [] }] },
              model_list: { item_list: [{ item_id: 12, model_item_key: 'seed-2-2-preview', name: '豆包 2.2 Turbo' }] },
              default_model: { model_item_key: 'seed-2-2-preview' },
            },
          },
        }],
      },
    })
  }
  const client = createDirectClient({
    auth: { resolveCookie: async () => 'sessionid=abc; passport_csrf_token=csrf', deviceParams: () => ({ deviceId: '1', webId: '2', fp: 'verify_1' }) },
    fetchImpl,
    log: { warn() {} },
  })
  const { models, error } = await client.fetchModels()
  assert.equal(error, '')
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'seed-2-2-preview')
  assert.equal(models[0].isDefault, true)
  assert.match(calls[0].url, /\/alice\/slot\/action_bar_v3\/brief_list\?/)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers.cookie, 'sessionid=abc; passport_csrf_token=csrf')
  assert.equal(JSON.parse(calls[0].init.body).bot_id, '7338286299411103781')
})

test('passport 签名：aid-sign / sign / qs / XOR5 编码与官方抓包一致', () => {
  assert.equal(
    computeAidSign({ aid: '497858', path: '/passport/web/get_qrcode/', ts: '1797681600' }),
    'd7c0859aed18ed7f5823fe0030770fa6f970e2d76181da9939e8414cedc4a8d2',
  )
  assert.equal(
    computeAidSign({ aid: '497858', path: '/passport/web/check_qrconnect/', ts: '1797681600' }),
    'f92cfcdc18c962329f36fea61cb629d06ce2364b7a59d46f5e541b57e6934fd7',
  )
  // XOR5-hex 编码：解码后为 "abc,aid"
  assert.equal(saixEncode('abc,aid'), '64676629646c61')
  const { sign } = signPassportParams({
    account_app_language: 'zh-CN',
    account_sdk_source: 'web',
    account_sdk_source_info: 'deadbeef',
    aid: '497858',
    biz_trace_id: '520fdefe',
    device_platform: 'web',
    fp: 'verify_x',
    is_from_ttaccountsdk: '1',
    language: 'zh',
    multi_login: '1',
  }, '2094abfcccefaeaffd24c622475fba10')
  assert.match(sign, /^[0-9a-f]{64}$/)
})

test('createDirectAuth：扫码登录 → 轮询 new/scanned/confirmed → 落盘 Cookie → 退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-direct-'))
  const statePath = join(dir, 'direct-auth.json')
  let pollStep = 0
  const calls = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    calls.push({ url: href, init })
    if (href === 'https://www.doubao.com/') {
      return new Response('', { status: 302, headers: { location: 'https://www.doubao.com/chat/' } })
    }
    if (href === 'https://www.doubao.com/chat/login') {
      return new Response('<html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'set-cookie': 'hook_slardar_session_id=slardar-1; Path=/; Domain=.doubao.com' },
      })
    }
    if (href.includes('/passport/safe/csrf_token/')) {
      return jsonResponse(
        { data: { passport_csrf_token: 'csrf-1' }, message: 'success' },
        { headers: { 'set-cookie': 'passport_csrf_token=csrf-1; Path=/; Domain=.doubao.com' } },
      )
    }
    if (href.includes('/passport/web/get_qrcode/')) {
      const headers = new Headers({ 'content-type': 'application/json' })
      headers.append('set-cookie', 'passport_csrf_token=csrf-qr; Path=/; Domain=.doubao.com')
      headers.append('set-cookie', 'odin_tt=odin-qr; Path=/; Domain=.doubao.com')
      return new Response(JSON.stringify({
        data: { token: 'qr-token', qrcode: 'data:image/png;base64,AAAA', expire_time: Math.floor(Date.now() / 1000) + 300 },
      }), { status: 200, headers })
    }
    if (href.includes('/passport/web/check_qrconnect/')) {
      pollStep += 1
      if (String(init?.headers?.cookie ?? '') !== '') {
        return jsonResponse({ data: { error_code: 2035, description: '非法请求' }, message: 'error' })
      }
      if (pollStep === 1) return jsonResponse({ data: { status: 'new', error_code: 0 } })
      if (pollStep === 2) return jsonResponse({ data: { status: 'scanned', error_code: 0 } })
      return jsonResponse({ data: { status: 'confirmed', error_code: 0, redirect_url: '/passport/web/callback?code=xyz' } })
    }
    if (href === 'https://www.doubao.com/passport/web/callback?code=xyz') {
      return new Response('<html></html>', {
        status: 302,
        headers: { location: 'https://www.doubao.com/chat/', 'set-cookie': 'sessionid=session-abc; Path=/; Domain=.doubao.com; HttpOnly' },
      })
    }
    if (href === 'https://www.doubao.com/chat/') {
      const headers = new Headers({ 'content-type': 'text/html' })
      headers.append('set-cookie', 'ttwid=ttwid-1; Path=/; Domain=.doubao.com')
      headers.append('set-cookie', 'sid_guard=guard-1; Path=/; Domain=.doubao.com')
      return new Response('<html></html>', { status: 200, headers })
    }
    throw new Error(`unexpected url: ${href}`)
  }
  try {
    const auth = createDirectAuth({
      fetchImpl,
      statePath,
      getConfig: () => ({ checkinCookie: '' }),
      discoverCookie: async () => undefined,
      loadCliSession: () => undefined,
      log: { warn() {}, debug() {} },
    })
    assert.equal(auth.status().loggedIn, false)

    const started = await auth.startLogin()
    assert.match(started.loginId, /^login_/)
    assert.match(started.qrDataUrl, /^data:image\/png;base64,/)
    assert.equal(started.status, 'waiting_scan')
    assert.equal(calls.some(call => call.url.includes('/passport/safe/csrf_token/')), false, 'CLI 扫码协议不应先取网页 CSRF')
    assert.equal(calls.some(call => call.url === 'https://www.doubao.com/'), false, 'CLI 扫码协议不应先访问首页')
    const qrCall = calls.find(call => call.url.includes('/passport/web/get_qrcode/'))
    assert.ok(qrCall)
    assert.equal(new URL(qrCall.url).origin, 'https://accounts.doubao.com')
    assert.equal(qrCall.init.headers['user-agent'], 'DoubaoCli/3.50.3')
    assert.equal(qrCall.init.headers['x-tt-passport-csrf-token'], undefined)
    assert.match(qrCall.init.headers['x-tt-passport-aid-sign'], /^[0-9a-f]{64}$/)
    assert.match(qrCall.init.headers['x-tt-passport-trace-id'], /^[0-9a-f]{8}$/)
    const qrParams = new URL(qrCall.url).searchParams
    assert.equal(qrParams.get('next'), 'https://www.doubao.com/chat/')
    assert.equal(qrParams.get('aid'), '1072024')
    assert.match(qrParams.get('did'), /^7\d{15}$/)
    assert.equal(qrParams.get('device_id'), qrParams.get('did'))
    assert.match(qrParams.get('iid'), /^7\d{15}$/)
    assert.equal(qrParams.get('version_code'), '2.41.1')
    assert.equal(qrParams.get('passport_jssdk_version'), '5.4.1')
    assert.equal(qrParams.get('passport_jssdk_type'), 'lite')
    assert.equal(qrParams.get('is_from_ttaccountsdk'), '1')
    assert.equal(qrParams.get('device_platform'), 'desktop')
    assert.equal(qrParams.get('account_app_language'), 'zh-CN')
    assert.equal(qrParams.get('fp'), null)
    assert.equal(qrParams.get('account_sdk_source_info'), null)
    assert.match(qrParams.get('ts'), /^\d{10}$/)
    assert.match(qrParams.get('sign'), /^[0-9a-f]{64}$/)
    assert.match(qrParams.get('qs'), /^[0-9a-f]+$/)

    const first = await auth.pollLogin(started.loginId)
    assert.equal(first.status, 'waiting_scan')
    const second = await auth.pollLogin(started.loginId)
    assert.equal(second.status, 'scanned')
    const third = await auth.pollLogin(started.loginId)
    assert.equal(third.status, 'confirmed')
    assert.equal(third.loggedIn, true)

    const pollCall = calls.find(call => call.url.includes('/passport/web/check_qrconnect/'))
    assert.match(pollCall.url, /token=qr-token/)
    assert.match(pollCall.url, /aid=1072024/)
    assert.equal(pollCall.init.headers.cookie, undefined, '轮询不应回传 get_qrcode 下发的 Cookie（否则 passport 返回 2035 非法请求）')
    assert.equal(new URL(pollCall.url).origin, 'https://accounts.doubao.com')
    const pollParams = new URL(pollCall.url).searchParams
    assert.equal(pollParams.get('next'), 'https://www.doubao.com/chat/')
    assert.equal(pollParams.get('did'), qrParams.get('did'))
    assert.equal(pollParams.get('device_id'), qrParams.get('did'))
    assert.equal(pollParams.get('iid'), qrParams.get('iid'))
    assert.equal(pollParams.get('web_id'), null)
    assert.match(pollParams.get('sign'), /^[0-9a-f]{64}$/)
    assert.equal(pollCall.init.headers['user-agent'], 'DoubaoCli/3.50.3')
    assert.equal(pollCall.init.headers['x-tt-passport-csrf-token'], undefined)
    assert.match(pollCall.init.headers['x-tt-passport-aid-sign'], /^[0-9a-f]{64}$/)
    const callbackCall = calls.find(call => call.url === 'https://www.doubao.com/passport/web/callback?code=xyz')
    assert.equal(callbackCall.init.headers['user-agent'], 'DoubaoCli/3.50.3')
    const chatCall = calls.find(call => call.url === 'https://www.doubao.com/chat/')
    assert.ok(chatCall, '应跟随登录回调重定向收集 Cookie')

    assert.equal(existsSync(statePath), true)
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.match(saved.cookies, /sessionid=session-abc/)
    assert.match(saved.cookies, /sid_guard=guard-1/)
    assert.match(saved.cookies, /ttwid=ttwid-1/)
    assert.equal(saved.device.deviceId, qrParams.get('did'))
    assert.equal(saved.device.webId.length > 10, true)
    assert.equal(saved.device.fp, `verify_${qrParams.get('did')}`)
    assert.equal(saved.device.iid, qrParams.get('iid'))

    assert.equal(auth.status().loggedIn, true)
    assert.equal(auth.status().source, '直连登录')
    const cookie = await auth.resolveCookie()
    assert.match(cookie, /sessionid=session-abc/)
    assert.equal(auth.deviceParams().deviceId, saved.device.deviceId)

    await auth.logout()
    assert.equal(existsSync(statePath), false)
    assert.equal(auth.status().loggedIn, false)
    assert.equal(await auth.resolveCookie(), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDirectAuth：扫码 2046 身份验证 → 发送短信验证码 → 校验并重发 check_qrconnect 完成登录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-direct-mfa-'))
  const statePath = join(dir, 'direct-auth.json')
  let pollStep = 0
  const pollUrls = []
  const calls = []
  const fetchImpl = async (url, init) => {
    const href = String(url)
    calls.push({ url: href, init })
    if (href === 'https://www.doubao.com/') {
      return new Response('', { status: 302, headers: { location: 'https://www.doubao.com/chat/login' } })
    }
    if (href === 'https://www.doubao.com/chat/login') {
      return new Response('<html></html>', {
        status: 200,
        headers: { 'set-cookie': 'ttwid=ttwid-mfa; Path=/; Domain=.doubao.com' },
      })
    }
    if (href.includes('/passport/safe/csrf_token/')) {
      return jsonResponse(
        { data: { passport_csrf_token: 'csrf-mfa' }, message: 'success' },
        { headers: { 'set-cookie': 'passport_csrf_token=csrf-mfa; Path=/; Domain=.doubao.com' } },
      )
    }
    if (href.includes('/passport/web/get_qrcode/')) {
      return jsonResponse({
        data: { token: 'qr-mfa', qrcode: 'data:image/png;base64,AAAA', expire_time: Math.floor(Date.now() / 1000) + 300 },
      }, { headers: { 'set-cookie': 'passport_csrf_token=csrf-mfa-qr; Path=/; Domain=.doubao.com' } })
    }
    if (href.includes('/passport/web/check_qrconnect/')) {
      pollStep += 1
      pollUrls.push(href)
      if (String(init?.headers?.cookie ?? '') !== '') {
        return jsonResponse({ data: { error_code: 2035, description: '非法请求' }, message: 'error' })
      }
      if (pollStep === 1) {
        return jsonResponse({
          data: {
            error_code: 2046,
            description: '为保证账号安全，暂不支持此操作',
            encrypt_uid: 'enc-uid-1',
            passport_scene: 'login',
            event_params: { verify_reason: 'ato', verify_scene: 'qr_connect' },
            biz_params: { passport_mfa_retry_tag: '1' },
            verify_ways: [
              { verify_way: 'mobile_sms_verify', act_type: '22', mobile: '176******56' },
              { verify_way: 'pwd_verify' },
            ],
          },
        })
      }
      return jsonResponse({ data: { status: 'confirmed', error_code: 0, redirect_url: 'https://www.doubao.com/passport/web/callback?code=mfa' } })
    }
    if (href.includes('/passport/web/send_code/')) {
      return jsonResponse({ data: { error_code: 0, mobile_ticket: 'mt-1' }, message: 'success' })
    }
    if (href.includes('/passport/web/validate_code/')) {
      return jsonResponse({ data: { error_code: 0, ticket: 'ticket-1' }, message: 'success' })
    }
    if (href === 'https://www.doubao.com/passport/web/callback?code=mfa') {
      return new Response('<html></html>', {
        status: 302,
        headers: { location: 'https://www.doubao.com/chat/', 'set-cookie': 'sessionid=session-mfa; Path=/; Domain=.doubao.com; HttpOnly' },
      })
    }
    if (href === 'https://www.doubao.com/chat/') {
      return new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }
    throw new Error(`unexpected url: ${href}`)
  }
  try {
    const auth = createDirectAuth({
      fetchImpl,
      statePath,
      getConfig: () => ({ checkinCookie: '' }),
      discoverCookie: async () => undefined,
      loadCliSession: () => undefined,
      log: { warn() {}, debug() {} },
    })
    const started = await auth.startLogin()
    const first = await auth.pollLogin(started.loginId)
    assert.equal(first.status, 'verification_required')
    assert.equal(first.loggedIn, false)
    assert.equal(first.errorCode, 2046)
    assert.equal(first.verification.mobile, '176******56')
    assert.equal(first.verification.smsAvailable, true)
    assert.deepEqual(first.verification.ways.map(item => item.way), ['mobile_sms_verify', 'pwd_verify'])
    assert.equal('encryptUid' in first.verification, false, '不应向前端暴露 encrypt_uid')
    assert.equal(existsSync(statePath), false)

    const sent = await auth.sendLoginCode(started.loginId)
    assert.equal(sent.codeSent, true)
    assert.equal(sent.mobile, '176******56')
    const sendCall = calls.find(call => call.url.includes('/passport/web/send_code/'))
    assert.equal(sendCall.init.method, 'POST')
    assert.equal(sendCall.init.headers['content-type'], 'application/x-www-form-urlencoded')
    assert.equal(sendCall.init.headers.cookie, undefined, 'MFA 接口同样不应回传预登录 Cookie')
    assert.match(sendCall.init.headers['x-tt-passport-aid-sign'], /^[0-9a-f]{64}$/)
    const sendUrl = new URL(sendCall.url)
    assert.equal(sendUrl.origin, 'https://accounts.doubao.com')
    assert.match(sendUrl.searchParams.get('sign'), /^[0-9a-f]{64}$/)
    assert.match(sendUrl.searchParams.get('qs'), /^[0-9a-f]+$/)
    const sendBody = new URLSearchParams(sendCall.init.body)
    assert.equal(sendBody.get('type'), '3737', 'type=22 应按官方 SDK 做 XOR5-hex 编码')
    assert.equal(sendBody.get('encrypt_uid'), 'enc-uid-1')
    assert.equal(sendBody.get('mix_mode'), '1')
    assert.equal(sendBody.get('fixed_mix_mode'), '1')
    assert.equal(sendBody.get('is6Digits'), '1')
    assert.equal(sendBody.get('mobile'), null)

    const verified = await auth.verifyLoginCode(started.loginId, '123456')
    assert.equal(verified.status, 'confirmed')
    assert.equal(verified.loggedIn, true)
    const validateCall = calls.find(call => call.url.includes('/passport/web/validate_code/'))
    assert.equal(validateCall.init.method, 'POST')
    assert.equal(validateCall.init.headers.cookie, undefined, '校验验证码接口同样不应回传预登录 Cookie')
    const validateBody = new URLSearchParams(validateCall.init.body)
    assert.equal(validateBody.get('code'), '343736313033', 'code 应按官方 SDK 做 XOR5-hex 编码')
    assert.equal(validateBody.get('type'), '3737')
    assert.equal(validateBody.get('encrypt_uid'), 'enc-uid-1')
    assert.equal(validateBody.get('mix_mode'), '1')
    assert.equal(validateBody.get('fixed_mix_mode'), '1')
    assert.equal(pollStep, 2)
    assert.equal(pollUrls[1], pollUrls[0], 'MFA 完成后重发 check_qrconnect 应复用首次已签名参数')
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.match(saved.cookies, /sessionid=session-mfa/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDirectAuth：未扫码登录时回退到手动配置的 Cookie 与本机 Cookie', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-direct-cfg-'))
  try {
    const auth = createDirectAuth({
      fetchImpl: async () => { throw new Error('不应发起请求') },
      statePath: join(dir, 'direct-auth.json'),
      getConfig: () => ({ checkinCookie: 'Cookie: foo=1; sessionid=manual-cookie' }),
      discoverCookie: async () => undefined,
      loadCliSession: () => undefined,
    })
    assert.equal(await auth.resolveCookie(), 'foo=1; sessionid=manual-cookie')
    assert.equal(auth.status().loggedIn, true)
    assert.equal(auth.status().source, '手动配置 Cookie')

    const discoveredAuth = createDirectAuth({
      fetchImpl: async () => { throw new Error('不应发起请求') },
      statePath: join(dir, 'missing.json'),
      getConfig: () => ({ checkinCookie: '' }),
      discoverCookie: async () => ({ cookie: 'sessionid=local-browser; x=1', source: 'Chrome' }),
      loadCliSession: () => undefined,
    })
    assert.equal(await discoveredAuth.resolveCookie(), 'sessionid=local-browser; x=1')
    assert.equal(discoveredAuth.status().loggedIn, true)
    assert.equal(discoveredAuth.status().source, 'Chrome')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDirectAuth：本机 CLI 登录态存在时优先复用 CLI Cookie 与设备 ID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-direct-cli-'))
  try {
    const cliSession = {
      cookie: 'sessionid=cli-session; ttwid=cli-ttwid',
      source: '豆包 CLI',
      userId: '3609077808366119',
      deviceId: '1439682693966540',
      savedAt: '2026-12-20T08:51:40.420Z',
      expiresAt: Date.now() + 60_000,
    }
    const auth = createDirectAuth({
      fetchImpl: async () => { throw new Error('不应发起请求') },
      statePath: join(dir, 'direct-auth.json'),
      getConfig: () => ({ checkinCookie: 'sessionid=manual-cookie' }),
      discoverCookie: async () => ({ cookie: 'sessionid=local-browser', source: 'Chrome' }),
      loadCliSession: () => cliSession,
      log: { warn() {}, debug() {} },
    })
    assert.equal(auth.status().loggedIn, true)
    assert.equal(auth.status().source, '豆包 CLI')
    assert.equal(auth.status().savedAt, cliSession.savedAt)
    assert.match(auth.status().message, /豆包 CLI/)
    assert.equal(await auth.resolveCookie(), 'sessionid=cli-session; ttwid=cli-ttwid')
    const device = auth.deviceParams()
    assert.equal(device.deviceId, '1439682693966540')
    assert.equal(device.fp, 'verify_1439682693966540')
    assert.match(device.webId, /^76\d{17}$/)
    assert.equal(auth.deviceParams().webId, device.webId, '同一会话内设备 webId 应保持稳定')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writePaddedString(buffer, offset, value) {
  const bytes = Buffer.from(String(value), 'utf8')
  buffer.writeUInt32LE(bytes.length, offset)
  bytes.copy(buffer, offset + 4)
  const padded = Math.ceil(bytes.length / 4) * 4
  buffer.fill(0, offset + 4 + bytes.length, offset + 4 + padded)
  return offset + 4 + padded
}

function buildCliSessionPlain({ userId = '3609077808366119', generation = 'A1B2C3D4E5F60718293A4B5C6D7E8F90', cookies = [] }) {
  const records = cookies.map(cookie => {
    const chunks = []
    const strBuf = Buffer.alloc(4 + Math.ceil(Buffer.byteLength(cookie.name) / 4) * 4 + 4 + Math.ceil(Buffer.byteLength(cookie.value) / 4) * 4 + 4 + Math.ceil(Buffer.byteLength(cookie.domain ?? '.doubao.com') / 4) * 4 + 4 + Math.ceil(Buffer.byteLength(cookie.path ?? '/') / 4) * 4)
    let off = 0
    off = writePaddedString(strBuf, off, cookie.name)
    off = writePaddedString(strBuf, off, cookie.value)
    off = writePaddedString(strBuf, off, cookie.domain ?? '.doubao.com')
    off = writePaddedString(strBuf, off, cookie.path ?? '/')
    const tail = Buffer.alloc(68)
    if (cookie.expiresAt !== undefined && cookie.expiresAt > 0) {
      tail.writeBigUInt64LE(BigInt(Math.floor(cookie.expiresAt + 11_644_473_600_000) * 1000), 8)
    }
    chunks.push(strBuf, tail)
    return Buffer.concat(chunks)
  })
  const recordsBuf = Buffer.concat(records)
  const header = Buffer.alloc(88)
  header.writeUInt32LE(2, 4)
  let off = 8
  off = writePaddedString(header, off, userId)
  off = writePaddedString(header, off, generation)
  header.writeUInt32LE(4, 64)
  header.writeUInt32LE(0, 68)
  header.writeUInt32LE(recordsBuf.length, 72)
  header.writeUInt32LE(recordsBuf.length - 4, 76)
  header.writeUInt32LE(1, 80)
  header.writeUInt32LE(cookies.length, 84)
  const whole = Buffer.concat([header, recordsBuf])
  whole.writeUInt32LE(whole.length - 4, 0)
  return whole
}

test('cli-session：解析 CLI Cookie 二进制存储、entropy 与 auth status 文本', () => {
  const now = 1_800_000_000_000
  const plain = buildCliSessionPlain({
    generation: '0123456789ABCDEF0123456789ABCDEF',
    cookies: [
      { name: 'sessionid', value: 'sid-1', expiresAt: now + 3_600_000 },
      { name: 'ttwid', value: 'tw-1', expiresAt: now + 3_600_000 },
      { name: 'expired_cookie', value: 'old', expiresAt: now - 1000 },
      { name: 'other_site', value: 'x', domain: '.example.com', expiresAt: now + 3_600_000 },
    ],
  })
  const parsed = parseCliSession(plain, { now })
  assert.equal(parsed.userId, '3609077808366119')
  assert.equal(parsed.generation, '0123456789ABCDEF0123456789ABCDEF')
  assert.equal(parsed.cookies, 'sessionid=sid-1; ttwid=tw-1')
  assert.equal(parsed.expiresAt, now + 3_600_000)
  assert.equal(
    buildCliSessionEntropy({ userId: 'u1', deviceId: 'd1' }),
    '{"aid":"1072024","did":"d1","environment":"production","format":1,"iid":"","product":"doubao-cli","scope":"doubao-cli-pc-login","user_id":"u1"}',
  )
  assert.deepEqual(
    parseCliAuthStatus('登录成功，账号已通过验证\n用户 ID：3609077808366119\n设备 ID：1439682693966540\n'),
    { userId: '3609077808366119', deviceId: '1439682693966540' },
  )
})

test('cli-session：Windows 登录存储使用 DCSW1 + DPAPI entropy 解密', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-cli-session-'))
  const userId = '3609077808366119'
  const deviceId = '1439682693966540'
  const now = 1_800_000_000_000
  const plain = buildCliSessionPlain({
    userId,
    cookies: [
      { name: 'sessionid', value: 'sid-cli', expiresAt: now + 3_600_000 },
      { name: 'ttwid', value: 'tw-cli', expiresAt: now + 3_600_000 },
    ],
  })
  try {
    mkdirSync(join(dir, userId), { recursive: true })
    writeFileSync(join(dir, 'account'), JSON.stringify({ format: 1, user_id: userId }))
    writeFileSync(join(dir, userId, 'session'), Buffer.concat([Buffer.from('DCSW1'), Buffer.from('cipher-bytes')]))
    let seenBlob = ''
    let seenEntropy = ''
    const loaded = loadCliSession({
      loginRoot: dir,
      platform: 'win32',
      cliPath: 'fake-doubao.exe',
      now,
      useCache: false,
      decrypt(blob, entropy) {
        seenBlob = blob.toString()
        seenEntropy = entropy.toString()
        return plain
      },
      queryAuthStatus(path) {
        assert.equal(path, 'fake-doubao.exe')
        return { userId, deviceId }
      },
    })
    assert.ok(loaded)
    assert.equal(seenBlob, 'cipher-bytes')
    assert.equal(seenEntropy, buildCliSessionEntropy({ userId, deviceId }))
    assert.equal(loaded.source, '豆包 CLI')
    assert.equal(loaded.userId, userId)
    assert.equal(loaded.deviceId, deviceId)
    assert.equal(loaded.cookie, 'sessionid=sid-cli; ttwid=tw-cli')
    assert.equal(loaded.expiresAt, now + 3_600_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('适配器：直连模式走 directRunner，思考与正文分块且不追加「💭」旁白', async () => {
  const config = normalizeConfig({ mode: 'direct', thinkingNarration: true })
  const model = {
    id: 'seed-2-2-preview',
    name: '豆包 2.2 Turbo',
    efforts: ['low', 'high'],
    defaultEffort: 'high',
    modelItemKey: 'seed-2-2-preview',
    itemId: '12',
  }
  let called
  const directRunner = {
    async runTask(task) {
      called = task
      task.onThought?.('先想一下')
      task.onText?.('你好')
      task.onText?.('！')
      return { ok: true, text: '你好！', errors: [], code: '', aborted: false }
    },
  }
  const cliRunner = { async runTask() { throw new Error('直连模式不应走 CLI') } }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: cliRunner,
    acpRunner: cliRunner,
    directRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: '打个招呼' }] }],
    reasoningEffort: 'high',
    system: '你是助手',
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.equal(called.model, model.id)
  assert.equal(called.modelEntry, model)
  assert.equal(called.effort, 'high')
  assert.match(called.prompt, /打个招呼/)
  assert.equal(called.prompt.includes('💭'), false)
  const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
  assert.equal(reasoning, '先想一下')
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, '你好！')
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'stop')
})

test('适配器：thinkingTitlePassthrough 时每个思考标题独立成块且不追加旁白引导', async () => {
  const config = normalizeConfig({ mode: 'direct', thinkingNarration: true, thinkingTitlePassthrough: true })
  const model = {
    id: 'seed-2-2-preview',
    name: '豆包 2.2 Turbo',
    efforts: ['low', 'high'],
    defaultEffort: 'high',
    modelItemKey: 'seed-2-2-preview',
    itemId: '12',
  }
  let called
  const directRunner = {
    async runTask(task) {
      called = task
      task.onThoughtTitle?.('正在思考')
      task.onThoughtTitle?.('明确用户需求')
      task.onText?.('好的')
      return { ok: true, text: '好的', errors: [], code: '', aborted: false }
    },
  }
  const cliRunner = { async runTask() { throw new Error('直连模式不应走 CLI') } }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: cliRunner,
    acpRunner: cliRunner,
    directRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: '打个招呼' }] }],
    reasoningEffort: 'high',
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.equal(called.prompt.includes('💭'), false, '开启透传标题后不再追加旁白引导')
  const reasoningIndexes = chunks
    .filter(chunk => chunk.type === 'reasoning-delta')
    .map(chunk => `${chunk.index}:${chunk.text}`)
  assert.deepEqual(reasoningIndexes, ['0:正在思考', '1:明确用户需求'])
  const starts = chunks.filter(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning')
  const ends = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block?.type === 'reasoning')
  assert.equal(starts.length, 2)
  assert.equal(ends.length, 2)
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, '好的')
})

test('直连工具协议：解析标签 JSON、流式截取与非法内容回退', () => {
  const tools = [
    { name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } },
    { name: 'read', description: '读取文件', parameters: { type: 'object' } },
  ]
  const instructions = buildDirectToolInstructions(tools)
  assert.match(instructions, /DSH 工具调用协议/)
  assert.match(instructions, /<dsh_tool_call>/)
  assert.match(instructions, /禁止调用豆包内置/)
  assert.match(instructions, /Linux 沙箱/)
  assert.match(instructions, /get_weather/)
  assert.ok(instructions.indexOf('DSH 工具调用协议') > instructions.indexOf('"get_weather"'), '调用协议应放在工具清单之后，避免被超长工具 JSON 冲淡')
  assert.match(instructions, /禁止只回复/)
  assert.match(instructions, /read\(\.\.\.\)/)
  assert.ok(instructions.indexOf('[立即执行：强制要求]') > instructions.indexOf('"get_weather"'), '强制调用要求应位于最末尾')
  assert.match(instructions, /<dsh_tool_call>\{"name":"read","arguments":\{"file_path":"实际文件路径"\}\}<\/dsh_tool_call>/)

  assert.deepEqual(parseDirectToolCalls('```json\n{"name":"get_weather","arguments":{"city":"上海"}}\n```', tools), [
    { name: 'get_weather', arguments: '{"city":"上海"}' },
  ])
  assert.deepEqual(parseDirectToolCalls('{"tool":"read","args":"{\\"file_path\\":\\"a.txt\\"}"}', tools), [
    { name: 'read', arguments: '{"file_path":"a.txt"}' },
  ])
  assert.deepEqual(parseDirectToolCalls('[{"name":"read","arguments":{}},{"name":"get_weather","arguments":{"city":"北京"}}]', tools).length, 2)
  assert.deepEqual(parseDirectToolCalls('{"name":"not_declared","arguments":{}}', tools), [])
  assert.deepEqual(parseDirectToolCalls('{"name":"read","arguments":"not-json"}', tools), [])

  const pieces = []
  const calls = []
  const stream = createDirectToolStream({ tools, onText: text => pieces.push(text), onToolCall: call => calls.push(call) })
  stream.push('先查一下\n<dsh_to')
  stream.push('ol_call>{"name":"get_weather",')
  stream.push('"arguments":{"city":"上海"}}</dsh_tool_call>\n然后回答')
  stream.flush()
  assert.equal(pieces.join(''), '先查一下\n\n然后回答')
  assert.deepEqual(calls, [{ name: 'get_weather', arguments: '{"city":"上海"}' }])

  const rawPieces = []
  const rawCalls = []
  const rawStream = createDirectToolStream({ tools, onText: text => rawPieces.push(text), onToolCall: call => rawCalls.push(call) })
  rawStream.push('<dsh_tool_call>{"name":"read","arguments":"oops"}</dsh_tool_call>')
  rawStream.flush()
  assert.equal(rawCalls.length, 0)
  assert.match(rawPieces.join(''), /<dsh_tool_call>/)
})

test('直连工具协议：兼容多个标签漏写闭合、JSON 粘连与前后夹带说明文字', () => {
  const tools = [
    { name: 'read', description: '读取文件', parameters: { type: 'object' } },
    { name: 'grep', description: '搜索内容', parameters: { type: 'object' } },
  ]
  // 真实踩坑输出：第二个调用紧跟在第一个标签后面，两个标签都没有闭合标签，消息到第二个 JSON 结束就停了
  const stalled = '停在这里了：继续读播放器剩余初始化代码和后端缓存/代理逻辑。 <dsh_tool_call>{"name":"read","arguments":{"file_path":"internal/web/static/app.js","offset":600,"limit":200}} <dsh_tool_call>{"name":"grep","arguments":{"pattern":"video_oss|video_cache","path":"."}}'
  const pieces = []
  const calls = []
  const stream = createDirectToolStream({ tools, onText: text => pieces.push(text), onToolCall: call => calls.push(call) })
  for (let i = 0; i < stalled.length; i += 7) stream.push(stalled.slice(i, i + 7))
  stream.flush()
  assert.deepEqual(calls, [
    { name: 'read', arguments: '{"file_path":"internal/web/static/app.js","offset":600,"limit":200}' },
    { name: 'grep', arguments: '{"pattern":"video_oss|video_cache","path":"."}' },
  ])
  assert.match(pieces.join(''), /停在这里了/)

  // 一个标签里两个 JSON 对象直接空格粘连
  assert.equal(parseDirectToolCalls('{"name":"read","arguments":{"file_path":"a.txt"}} {"name":"grep","arguments":{"pattern":"x"}}', tools).length, 2)
  // JSON 前后夹带说明文字
  assert.deepEqual(parseDirectToolCalls('我先调用工具：{"name":"read","arguments":{"file_path":"a.txt"}} 然后再看', tools), [
    { name: 'read', arguments: '{"file_path":"a.txt"}' },
  ])
  // 嵌套对象/含括号字符串不会截断参数
  assert.deepEqual(parseDirectToolCalls(String.raw`{"name":"read","arguments":{"file_path":"a}b.txt","meta":{"x":"}{\"y\""}}}`, tools), [
    { name: 'read', arguments: '{"file_path":"a}b.txt","meta":{"x":"}{\\"y\\""}}' },
  ])

  // 单个标签未闭合、后面跟说明文字，在流结束时也能解析出调用
  const tailPieces = []
  const tailCalls = []
  const tailStream = createDirectToolStream({ tools, onText: text => tailPieces.push(text), onToolCall: call => tailCalls.push(call) })
  tailStream.push('<dsh_tool_call>{"name":"read","arguments":{"file_path":"a.txt"}} 后面是说明文字')
  tailStream.flush()
  assert.deepEqual(tailCalls, [{ name: 'read', arguments: '{"file_path":"a.txt"}' }])
  assert.equal(tailPieces.join(''), '')
})

test('适配器：直连模式把思考块（reasoning）里的工具调用标签也转成原生 tool-call', async () => {
  const config = normalizeConfig({ mode: 'direct' })
  const model = { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', efforts: ['high'], defaultEffort: 'high', modelItemKey: 'person-deepseek-v4-1-flash-261017', itemId: '10001' }
  const tools = [
    { name: 'read', description: '读取文件', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
    { name: 'grep', description: '搜索内容', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } } } },
  ]
  let mode = 'closed'
  const directRunner = {
    async runTask(task) {
      task.onThought?.('继续定位重复根因，先看 index.html 版本号。\n')
      if (mode === 'closed') {
        task.onThought?.('<dsh_tool_call>{"name":"grep","arguments":{"pattern":"app.js?v=|version","path":"internal/web/static/index.html"}}</dsh_tool_call>')
      } else {
        // 流结束时仍没有闭合标签
        task.onThought?.('<dsh_tool_call>{"name":"grep","arguments":{"pattern":"app.js?v=|version","path":"internal/web/static/index.html"}}')
      }
      return { ok: true, text: '', errors: [], code: '', aborted: false }
    },
  }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('直连模式不应走 CLI') } },
    directRunner,
    getDisplayName: () => '豆包 CLI',
  })

  for (const testMode of ['closed', 'unclosed']) {
    mode = testMode
    const chunks = []
    for await (const chunk of adapter.stream({
      model: model.id,
      tools,
      messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }],
      signal: new AbortController().signal,
    })) {
      chunks.push(chunk)
    }
    const reasoning = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning').map(chunk => chunk.block.text).join('')
    assert.match(reasoning, /继续定位重复根因/, `${testMode}：思考正文应保留`)
    assert.doesNotMatch(reasoning, /dsh_tool_call/, `${testMode}：标签不应留在思考内容里`)
    const toolBlocks = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
    assert.equal(toolBlocks.length, 1, `${testMode}：应产出 1 个原生 tool-call`)
    assert.equal(toolBlocks[0].block.name, 'grep')
    assert.deepEqual(JSON.parse(toolBlocks[0].block.arguments), { pattern: 'app.js?v=|version', path: 'internal/web/static/index.html' })
    const reasoningEnd = chunks.findIndex(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning')
    const toolStart = chunks.findIndex(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call')
    assert.ok(reasoningEnd !== -1 && toolStart !== -1 && reasoningEnd < toolStart, `${testMode}：应先结束思考块再开始工具调用块`)
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.equal(finish.reason.kind, 'tool-calls')
  }
})

test('适配器：直连模式注入 DSH 工具声明并产出原生 tool-call 块，finish 为 tool-calls', async () => {
  const config = normalizeConfig({ mode: 'direct' })
  const model = { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: [], modelItemKey: 'seed-2-2-preview', itemId: '12' }
  const tools = [
    { name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  ]
  let called
  const directRunner = {
    async runTask(task) {
      called = task
      task.onText?.('先查一下\n<dsh_to')
      task.onText?.('ol_call>{"name":"get_weather","arguments":{"city":"上海"}}</dsh_tool_call>')
      return { ok: true, text: '先查一下\n<dsh_tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</dsh_tool_call>', errors: [], code: '', aborted: false }
    },
  }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('直连模式不应走 CLI') } },
    directRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: '上海天气' }] }],
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.match(called.prompt, /DSH 工具调用协议/)
  assert.match(called.prompt, /get_weather/)
  const toolBlocks = chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
  assert.equal(toolBlocks.length, 1)
  assert.equal(toolBlocks[0].block.name, 'get_weather')
  assert.deepEqual(JSON.parse(toolBlocks[0].block.arguments), { city: '上海' })
  assert.equal(typeof toolBlocks[0].block.id, 'string')
  assert.ok(toolBlocks[0].block.id.length > 0)
  const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
  assert.equal(deltas.length, 1)
  assert.equal(deltas[0].name, 'get_weather')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '先查一下\n')
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'tool-calls')
})

test('适配器：直连模式带工具时走 ACP 原生工具桥接运行器（不再走提示词标签协议）', async () => {
  const config = normalizeConfig({ mode: 'direct' })
  const model = { id: 'seed-2-2-preview', name: '豆包 2.2 Turbo', efforts: [], modelItemKey: 'seed-2-2-preview', itemId: '12' }
  const tools = [
    { name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
  ]
  const calls = []
  const nativeToolRunner = {
    async runTask(task) {
      calls.push(task)
      if (calls.length === 1) {
        task.onText?.('先查一下\n')
        task.onToolCall?.({ id: 'call_native_1', name: 'get_weather', arguments: '{"city":"上海"}' })
        return { ok: true, text: '', errors: [], code: '', aborted: false, toolCalls: true }
      }
      task.onText?.('上海今天晴。')
      return { ok: true, text: '上海今天晴。', errors: [], code: '', aborted: false, final: true }
    },
  }
  let directRunnerCalls = 0
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('原生模式不应走 CLI') } },
    directRunner: { async runTask() { directRunnerCalls += 1; throw new Error('原生模式不应走直连提示词标签') } },
    nativeToolRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const userMessages = [{ role: 'user', content: [{ type: 'text', text: '上海天气' }] }]
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages: userMessages,
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.equal(directRunnerCalls, 0)
  assert.equal(calls.length, 1)
  assert.match(calls[0].prompt, /MCP 服务器 dsh-tools/)
  assert.match(calls[0].prompt, /mcp__acp_\*__/)
  assert.match(calls[0].prompt, /豆包内置的 Shell\/Bash\/终端/)
  assert.match(calls[0].prompt, /会话模式：DSH 原生工具托管/)
  assert.match(calls[0].prompt, /过程说明要求/, '原生桥接模式的 Task 会话不透出隐藏思维链，应沿用「💭」过程旁白')
  assert.doesNotMatch(calls[0].prompt, /DSH 工具调用协议/)
  assert.equal(calls[0].messages, userMessages)
  assert.deepEqual(calls[0].tools, [{ name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }])
  const toolBlock = chunks.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
  assert.equal(toolBlock.block.id, 'call_native_1')
  assert.equal(toolBlock.block.name, 'get_weather')
  assert.equal(toolBlock.block.arguments, '{"city":"上海"}')
  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'tool-calls')

  // 第二轮：工具结果历史原样交给运行器续接（压平 prompt 只用于新会话）。
  const messages2 = [
    ...userMessages,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_native_1', name: 'get_weather', arguments: '{"city":"上海"}' }] },
    { role: 'tool', toolCallId: 'call_native_1', content: [{ type: 'text', text: '晴 25℃' }] },
  ]
  const chunks2 = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages: messages2,
    signal: new AbortController().signal,
  })) {
    chunks2.push(chunk)
  }
  assert.equal(calls.length, 2)
  assert.equal(calls[1].messages, messages2)
  assert.equal(chunks2.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), '上海今天晴。')
  assert.equal(chunks2.find(chunk => chunk.type === 'finish').reason.kind, 'stop')
})

test('适配器：原生工具桥接模式下「💭」旁白与内置工具活动卡片都渲染成 reasoning 块', async () => {
  const config = normalizeConfig({ mode: 'direct' })
  const model = { id: 'm1', name: 'M1', efforts: [] }
  const tools = [{ name: 'bash', description: '执行命令', parameters: { type: 'object', properties: {} } }]
  const nativeToolRunner = {
    async runTask(task) {
      task.onText?.('💭 先看看目录，再决定下一步。\n\n')
      task.onActivity?.({
        kind: 'tool-activity',
        phase: 'call',
        toolCallId: 'builtin-1',
        title: '查看目录内容',
        kindName: 'read',
        status: 'in_progress',
        text: '',
      })
      task.onActivity?.({
        kind: 'tool-activity',
        phase: 'update',
        toolCallId: 'builtin-1',
        title: '查看目录内容',
        kindName: 'read',
        status: 'completed',
        text: '[文件] a.txt\n[文件] b.txt',
      })
      task.onText?.('💭 目录里有 a.txt 和 b.txt。\n\n共 2 个文件。')
      return { ok: true, text: '', errors: [], code: '', aborted: false, final: true }
    },
  }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('不应走 CLI') } },
    directRunner: { async runTask() { throw new Error('原生桥接模式不应走直连提示词通道') } },
    nativeToolRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: '看看目录' }] }],
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  const reasoningBlocks = chunks
    .filter(chunk => chunk.type === 'block-end' && chunk.block?.type === 'reasoning')
    .map(chunk => chunk.block.text)
  const reasoningText = reasoningBlocks.join('\n---\n')
  assert.match(reasoningText, /先看看目录，再决定下一步/)
  assert.match(reasoningText, /查看目录内容/)
  assert.match(reasoningText, /目录里有 a\.txt 和 b\.txt/)
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, '共 2 个文件。')
  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'stop')
})

test('适配器：直连模式关闭 toolBridgeEnabled 时退回提示词标签协议', async () => {
  const config = normalizeConfig({ mode: 'direct', toolBridgeEnabled: false })
  const model = { id: 'm1', name: 'M1', efforts: [] }
  const tools = [{ name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: {} } }]
  let nativeCalls = 0
  let directCalled
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [model],
    findModel: id => (id === model.id ? model : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('不应走 CLI') } },
    directRunner: {
      async runTask(task) {
        directCalled = task
        return { ok: true, text: '普通回答', errors: [], code: '', aborted: false }
      },
    },
    nativeToolRunner: {
      async runTask() {
        nativeCalls += 1
        return { ok: true, text: '', errors: [], code: '', aborted: false }
      },
    },
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: model.id,
    tools,
    messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  assert.equal(nativeCalls, 0)
  assert.ok(directCalled !== undefined)
  assert.match(directCalled.prompt, /DSH 工具调用协议/)
  assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'stop')
})

test('适配器：工具结果历史压平带工具名与失败标记', () => {
  const prompt = flattenMessages([
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' }] },
    { role: 'tool', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: '文件不存在' }] },
    { role: 'user', content: [{ type: 'text', text: '换一个路径' }] },
  ], { maxChars: 10000 })
  assert.match(prompt, /\[工具调用 read\(\{"file_path":"a.txt"\}\)\]/)
  assert.match(prompt, /\[工具结果（read，失败）\]\n文件不存在/)
  assert.match(prompt, /\[用户\]\n换一个路径/)
})

test('适配器：提示词过长时压缩较早的工具结果并保留最近 3 条', () => {
  const messages = []
  for (let i = 0; i < 10; i += 1) {
    messages.push({ role: 'tool', content: [{ type: 'text', text: `BODY${i}${'z'.repeat(16000)}END${i}` }] })
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: '继续' }] })
  const prompt = flattenMessages(messages, { maxChars: 260000 })
  assert.match(prompt, /较早的工具结果已省略 \d+ 字符/)
  assert.ok(!prompt.includes(`BODY0${'z'.repeat(16000)}END0`), '最早的工具结果应被压缩')
  for (const idx of [7, 8, 9]) {
    assert.ok(prompt.includes(`BODY${idx}${'z'.repeat(16000)}END${idx}`), `最近的工具结果 ${idx} 应完整保留`)
  }
  assert.ok(prompt.length < 80000, `压缩后长度应明显下降，实际 ${prompt.length}`)
})

test('适配器：直连模式失败时带 DOUBAO_DIRECT_ERROR 与可操作提示', async () => {
  const config = normalizeConfig({ mode: 'direct' })
  const directRunner = {
    async runTask() {
      return { ok: false, text: '', errors: ['直连登录已失效，请在 DSH 设置 →「豆包 CLI」→「直连登录」重新扫码登录'], code: '710012001', aborted: false }
    },
  }
  const adapter = createDoubaoCliAdapter({
    getConfig: () => config,
    getModels: () => [{ id: 'm1', name: 'M1', efforts: [] }],
    findModel: id => (id === 'm1' ? { id: 'm1', name: 'M1', efforts: [] } : undefined),
    ensureModels: async () => {},
    getStatus: () => ({ mode: 'direct', direct: { message: '' } }),
    client: { async runTask() { throw new Error('不应走 CLI') } },
    directRunner,
    getDisplayName: () => '豆包 CLI',
  })
  const chunks = []
  for await (const chunk of adapter.stream({
    model: 'm1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    signal: new AbortController().signal,
  })) {
    chunks.push(chunk)
  }
  const finish = chunks.find(chunk => chunk.type === 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, '710012001')
  assert.match(finish.reason.failure.message, /扫码登录/)
})

test('服务：直连目录、未登录回退 CLI、失败回退与测试直连', async () => {
  const llm = {
    registerAdapter: () => () => {},
    registerConfigurableProviders: () => () => {},
    registerModelDiscovery: () => () => {},
  }
  const config = normalizeConfig({ mode: 'direct', hiddenModelIds: ['hidden-model'] })
  const service = new DoubaoCliService({ llm }, () => config, { info() {}, warn() {}, debug() {} })
  service.client.probe = async () => ({ installed: true, version: '3.36.0', loggedIn: true, message: '已登录', checkedAt: '' })
  service.client.fetchModels = async () => ({
    models: [{ id: 'cli-model', name: 'CLI 模型', efforts: ['high'], isDefault: true }],
    error: '',
  })

  // 1. 未登录：回退 CLI 目录并给出登录提示（mock 掉本机已落盘的真实登录态，避免依赖运行环境）
  service.directAuth.status = () => ({ loggedIn: false, source: '', savedAt: '', message: '直连模式尚未登录：请在设置页「直连登录」里扫码登录' })
  service.directAuth.resolveCookie = async () => ''
  await service.ensureModels(true)
  assert.deepEqual(service.models.map(model => model.id), ['cli-model'])
  assert.match(service.lastError, /尚未登录/)
  assert.equal(service.directError, '')

  // 2. 已登录：拉取直连目录并按 hiddenModelIds 过滤
  const directModels = [
    { id: 'hidden-model', name: '隐藏模型', efforts: [] },
    { id: 'direct-model', name: '直连模型', efforts: ['low', 'high'], defaultEffort: 'high', isDefault: true },
  ]
  service.directAuth.resolveCookie = async () => 'sessionid=abc'
  service.directAuth.status = () => ({ loggedIn: true, source: '直连登录', savedAt: '', message: '已通过扫码登录豆包网页账号' })
  service.directClient.fetchModels = async () => ({ models: directModels, error: '' })
  service.loadedAt = 0
  await service.ensureModels(true)
  assert.deepEqual(service.models.map(model => model.id), ['direct-model'])
  assert.equal(service.rawModels.length, 2)
  assert.equal(service.lastError, '')
  assert.equal(service.directError, '')
  const status = service.status()
  assert.equal(status.mode, 'direct')
  assert.equal(status.direct.loggedIn, true)
  assert.equal(status.direct.modelCount, 1)
  assert.equal(status.config.mode, 'direct')

  // 3. 测试直连：选默认模型、透传思考与正文
  let testedEntry
  service.directClient.runTask = async (task) => {
    testedEntry = task.modelEntry
    task.onThought?.('想')
    task.onText?.('OK')
    return { ok: true, text: '', errors: [], code: '' }
  }
  const testResult = await service.runDirectTest()
  assert.equal(testedEntry.id, 'direct-model')
  assert.equal(testResult.ok, true)
  assert.equal(testResult.text, 'OK')
  assert.equal(testResult.thought, '想')
  assert.equal(testResult.model, 'direct-model')

  // 4. 直连目录失败：记录 directError 并回退 CLI 目录
  service.directClient.fetchModels = async () => ({ models: [], error: '豆包网页接口暂时不可用' })
  service.loadedAt = 0
  await service.ensureModels(true)
  assert.equal(service.directError, '豆包网页接口暂时不可用')
  assert.deepEqual(service.models.map(model => model.id), ['cli-model'])
})

test('路由：直连状态、扫码轮询、退出与测试直连接口', async () => {
  const calls = []
  const service = {
    directStatus: () => ({ loggedIn: true, source: '直连登录', error: '', modelCount: 3 }),
    startDirectLogin: async () => ({ loginId: 'login_1', qrDataUrl: 'data:image/png;base64,AAAA', expiresAt: '', status: 'waiting_scan', message: '请扫码' }),
    pollDirectLogin: async loginId => ({ loginId, status: 'scanned', loggedIn: false, message: '已扫码' }),
    directLogout: async () => ({ loggedIn: false, source: '', error: '', modelCount: 0 }),
    runDirectTest: async model => {
      calls.push(model)
      return { ok: true, text: 'OK', thought: '', error: '', code: '', model: model || 'seed-2-2-preview', elapsedMs: 88 }
    },
  }
  const handler = createRouteHandler(service)
  const makeRes = () => {
    const chunks = []
    return {
      statusCode: 0,
      writeHead(status) { this.statusCode = status },
      end(body) { chunks.push(String(body ?? '')) },
      json() { return JSON.parse(chunks.join('')) },
    }
  }
  const makeReq = (method, path, body) => {
    const stream = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
    return Object.assign(stream, { method, url: path })
  }

  let res = makeRes()
  await handler(makeReq('GET', `${ROUTE_PREFIX}/direct/status`), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().loggedIn, true)
  assert.equal(res.json().modelCount, 3)

  res = makeRes()
  await handler(makeReq('POST', `${ROUTE_PREFIX}/direct/login/start`, {}), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().loginId, 'login_1')

  res = makeRes()
  await handler(makeReq('POST', `${ROUTE_PREFIX}/direct/login/poll`, { loginId: 'login_1' }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().status, 'scanned')

  res = makeRes()
  await handler(makeReq('POST', `${ROUTE_PREFIX}/direct/login/poll`, {}), res)
  assert.equal(res.statusCode, 400)

  res = makeRes()
  await handler(makeReq('POST', `${ROUTE_PREFIX}/direct/logout`, {}), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
  assert.equal(res.json().loggedIn, false)

  res = makeRes()
  await handler(makeReq('POST', `${ROUTE_PREFIX}/direct/test`, { model: 'seed-2-2-preview' }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().ok, true)
  assert.equal(res.json().text, 'OK')
  assert.deepEqual(calls, ['seed-2-2-preview'])
})