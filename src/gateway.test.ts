import { describe, expect, it } from 'vitest'
import { DEFAULT_THINKING } from './gateway.ts'
import {
  anthropicMessageStart,
  buildGatewayHeaders,
  buildGatewayRequestContext,
  anthropicToOpenAi,
  buildDegradedBody,
  createAnthropicStreamTranslator,
  DEFAULT_SIGNATURE_REWRITES,
  deriveCustomRewrites,
  effectiveRewrites,
  estimateAnthropicInputTokens,
  fetchZaiCatalog,
  fetchZaiQuota,
  isSseDoneLine,
  learnModelInCatalog,
  mapUpstreamError,
  maskSecret,
  mergeModelCatalogs,
  migrateModelCatalog,
  normalizeChatChunk,
  parseEnterpriseModels,
  parseModelCatalog,
  parseUpstreamSse,
  providerFor,
  sanitizeBody,
  summarizeUsage,
  zaiUpstreamId,
} from './gateway.ts'
import type { AnthropicBody, ModelInfo, UpstreamChunk, UsageEntry } from './gateway.ts'

function chunk(partial: Partial<UpstreamChunk>): UpstreamChunk {
  return partial as UpstreamChunk
}

function textDelta(text: string, finish?: string): UpstreamChunk {
  return chunk({ choices: [{ delta: { content: text }, ...(finish ? { finish_reason: finish } : {}) }] })
}

function types(events: { type: string }[]): string[] {
  return events.map((event) => event.type)
}

describe('anthropic stream translator', () => {

  it('message_start carries role/model and empty content', () => {
    const start = anthropicMessageStart('hy3')
    expect(start.type).toBe('message_start')
    const message = start.message as Record<string, unknown>
    expect(message.role).toBe('assistant')
    expect(message.model).toBe('hy3')
    expect(message.content).toEqual([])
    expect(message.stop_reason).toBeNull()
  })

  it('text stream: one text block, deltas, stop and usage in message_delta', () => {
    const t = createAnthropicStreamTranslator(false)
    expect(types(t.push(textDelta('he')))).toEqual(['content_block_start', 'content_block_delta'])
    expect(types(t.push(textDelta('llo', 'stop')))).toEqual(['content_block_delta'])
    const tail = t.finish()
    expect(types(tail)).toEqual(['content_block_stop', 'message_delta', 'message_stop'])
    const messageDelta = tail[1] as { delta: { stop_reason: string }; usage: { input_tokens: number; output_tokens: number } }
    expect(messageDelta.delta.stop_reason).toBe('end_turn')
    expect(messageDelta.usage).toEqual({ input_tokens: 0, output_tokens: 0 })
  })

  it('usage from final chunk lands in message_delta', () => {
    const t = createAnthropicStreamTranslator(false)
    t.push(chunk({ choices: [{ delta: { content: 'a' } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }))
    const tail = t.finish()
    const messageDelta = tail[1] as { usage: { input_tokens: number; output_tokens: number } }
    expect(messageDelta.usage).toEqual({ input_tokens: 7, output_tokens: 3 })
    expect(t.getUsage()?.prompt_tokens).toBe(7)
  })

  it('thinking then text: separate blocks with incrementing indices', () => {
    const t = createAnthropicStreamTranslator(false)
    const first = t.push(chunk({ choices: [{ delta: { reasoning_content: '想' } }] }))
    expect(types(first)).toEqual(['content_block_start', 'content_block_delta'])
    expect((first[1] as { delta: { type: string } }).delta.type).toBe('thinking_delta')
    const second = t.push(textDelta('答'))
    expect(types(second)).toEqual(['content_block_stop', 'content_block_start', 'content_block_delta'])
    expect((second[1] as { content_block: { type: string; index?: number } }).content_block.type).toBe('text')
    expect((second[1] as { index: number }).index).toBe(1)
    const tail = t.finish()
    expect(types(tail)).toEqual(['content_block_stop', 'message_delta', 'message_stop'])
  })

  it('suppressReasoning drops thinking deltas, text path unaffected', () => {
    const t = createAnthropicStreamTranslator(true)
    expect(t.push(chunk({ choices: [{ delta: { reasoning_content: '深度思考' } }] }))).toEqual([])
    expect(t.push(textDelta('正文'))).toHaveLength(2)
    t.finish()
  })

  it('thinking-only stream: thinking block closed, no duplicate banner', () => {
    const t = createAnthropicStreamTranslator(false)
    t.push(chunk({ choices: [{ delta: { reasoning_content: '只想不说' } }], usage: { prompt_tokens: 1, completion_tokens: 4 } }))
    const tail = t.finish()
    // 思考块已真实下发给客户端，收尾只关闭它，不再注入重复的 banner
    expect(types(tail)).toEqual(['content_block_stop', 'message_delta', 'message_stop'])
  })

  it('suppressed thinking-only stream degrades to banner text block', () => {
    const t = createAnthropicStreamTranslator(true)
    t.push(chunk({ choices: [{ delta: { reasoning_content: '只想不说' } }], usage: { prompt_tokens: 1, completion_tokens: 4 } }))
    const tail = t.finish()
    expect(types(tail)).toEqual(['content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop'])
    const banner = tail[1] as { delta: { text: string } }
    expect(banner.delta.text).toContain('〔模型思考过程，未产出最终回答〕只想不说')
  })

  it('tool call: block opens with id/name, arguments stream as input_json_delta', () => {
    const t = createAnthropicStreamTranslator(false)
    const first = t.push(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }] } }] }))
    expect(types(first)).toEqual(['content_block_start', 'content_block_delta'])
    const blockStart = first[0] as { index: number; content_block: { type: string; id: string; name: string; input: unknown } }
    expect(blockStart.content_block).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'read_file', input: {} })
    expect((first[1] as { delta: { partial_json: string } }).delta.partial_json).toBe('{"pa')
    const second = t.push(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th: 1}' } }] } }] }))
    expect((second[0] as { delta: { partial_json: string } }).delta.partial_json).toBe('th: 1}')
    t.push(chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
    const tail = t.finish()
    const messageDelta = tail[1] as { delta: { stop_reason: string } }
    expect(messageDelta.delta.stop_reason).toBe('tool_use')
  })

  it('tool call with late name: buffered arguments flush when the block opens', () => {
    const t = createAnthropicStreamTranslator(false)
    // 首个 delta 带 arguments 但 name 未到：不能开块，也不能丢参数
    expect(t.push(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: '', arguments: '{"x"' } }] } }] }))).toEqual([])
    const second = t.push(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'run' } }] } }] }))
    // name 到达即开块，并把先前积压的参数立即补发
    expect(types(second)).toEqual(['content_block_start', 'content_block_delta'])
    expect((second[1] as { delta: { partial_json: string } }).delta.partial_json).toBe('{"x"')
    const third = t.push(chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] }))
    expect((third[0] as { delta: { partial_json: string } }).delta.partial_json).toBe('}')
  })

  it('stop reason length maps to max_tokens', () => {
    const t = createAnthropicStreamTranslator(false)
    t.push(textDelta('abc', 'length'))
    const tail = t.finish()
    expect((tail[1] as { delta: { stop_reason: string } }).delta.stop_reason).toBe('max_tokens')
  })

  it('truncated finish does not fabricate content', () => {
    const t = createAnthropicStreamTranslator(false)
    const tail = t.finish(true)
    expect(types(tail)).toEqual(['message_delta', 'message_stop'])
  })
})

describe('anthropicToOpenAi image & params mapping', () => {
  it('user image block maps to image_url data URL instead of being dropped', () => {
    const body = {
      model: 'hy4-preview',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '这是什么？' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
        ],
      }],
    } as unknown as AnthropicBody
    const out = anthropicToOpenAi(body)
    expect(out.messages).toContainEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
    })
  })

  it('tool_result images split into a following user message, text stays in tool message', () => {
    const body = {
      model: 'hy3',
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 't1',
          content: [
            { type: 'text', text: '截图如下' },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BB' } },
          ],
        }],
      }],
    } as unknown as AnthropicBody
    const out = anthropicToOpenAi(body)
    expect(out.messages).toContainEqual({ role: 'tool', content: '截图如下', tool_call_id: 't1' })
    expect(out.messages).toContainEqual({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BB' } }],
    })
  })

  it('tool_choice none maps to none (previously silently became auto)', () => {
    const body = {
      model: 'hy3',
      tool_choice: { type: 'none' },
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as AnthropicBody
    expect(anthropicToOpenAi(body).tool_choice).toBe('none')
  })

  it('stop_sequences maps to stop', () => {
    const body = {
      model: 'hy3',
      stop_sequences: ['END', 'STOP'],
      messages: [{ role: 'user', content: 'hi' }],
    } as unknown as AnthropicBody
    expect(anthropicToOpenAi(body).stop).toEqual(['END', 'STOP'])
  })
})

describe('official WorkBuddy 5.13.2 gateway identity', () => {
  it('uses WorkBuddy desktop identity, current CLI version, private-data=true and trace headers', () => {
    const headers = buildGatewayHeaders({ id: 'a', access_token: 'token-not-asserted', uid: 'uid-a', domain: 'workbuddy.cn', variant: 'cn' }, {
      conversationId: 'conv-a', conversationRequestId: 'req-a', acpConnectionId: 'acp-a',
    })
    expect(headers['X-IDE-Type']).toBe('WorkBuddy')
    expect(headers['X-IDE-Name']).toBe('WorkBuddy')
    expect(headers['X-IDE-Version']).toBe('5.13.2')
    expect(headers['X-Private-Data']).toBe('true')
    expect(headers['User-Agent']).toBe('WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0')
    expect(headers['X-Domain']).toBe('www.workbuddy.cn')
    expect(headers['X-Conversation-ID']).toBe('conv-a')
    expect(headers['X-Conversation-Request-ID']).toBe('req-a')
    expect(headers['acp-connection-id']).toBe('acp-a')
    expect(headers['X-Conversation-Message-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['X-Request-ID']).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers['traceparent']).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(headers['b3']).toMatch(/^[0-9a-f]{32}-[0-9a-f]{16}-1-[0-9a-f]{16}$/)
    expect(headers['X-B3-TraceId']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['X-B3-ParentSpanId']).toMatch(/^[0-9a-f]{16}$/)
    expect(headers['X-B3-SpanId']).toMatch(/^[0-9a-f]{16}$/)
    expect(headers['X-B3-Sampled']).toBe('1')
    expect(headers['X-Trace-ID']).toMatch(/^[0-9a-f]{32}$/)
    expect(headers['Accept-Encoding']).toBe('identity')
  })

  it('generates context when client headers are absent and preserves valid client headers', () => {
    const generated = buildGatewayRequestContext({ headers: {} } as never)
    expect(generated.conversationId).toMatch(/^[0-9a-f-]{36}$/)
    const preserved = buildGatewayRequestContext({ headers: {
      'x-conversation-id': 'conv-client', 'x-conversation-request-id': ['req-client'], 'acp-connection-id': 'acp-client',
    } } as never)
    expect(preserved).toEqual({ conversationId: 'conv-client', conversationRequestId: 'req-client', acpConnectionId: 'acp-client' })
  })
})

describe('mapUpstreamError', () => {
  it('maps statuses to standard error types', () => {
    expect(mapUpstreamError(401, 'x').type).toBe('authentication_error')
    expect(mapUpstreamError(404, 'x').type).toBe('not_found_error')
    expect(mapUpstreamError(429, 'x').type).toBe('rate_limit_error')
    expect(mapUpstreamError(529, 'x').type).toBe('overloaded_error')
    expect(mapUpstreamError(502, 'x').type).toBe('api_error')
    expect(mapUpstreamError(400, 'service info not found').type).toBe('not_found_error')
    expect(mapUpstreamError(400, 'bad field').type).toBe('invalid_request_error')
  })

  it('passes retry-after through as seconds', () => {
    expect(mapUpstreamError(429, 'x', '12').retryAfterSec).toBe(12)
    expect(mapUpstreamError(429, 'x').retryAfterSec).toBeUndefined()
    // HTTP-date 等无法解析的值不透传
    expect(mapUpstreamError(429, 'x', 'Wed, 21 Oct 2026 07:28:00 GMT').retryAfterSec).toBeUndefined()
  })
})

describe('SSE 终止帧精确匹配（[DONE] 子串不再丢正文）', () => {
  it('正文含 [DONE] 子串的 delta 保留；data: [DONE] 各种变体仍判为终止帧', () => {
    const chunks = parseUpstreamSse('data: {"choices":[{"delta":{"content":"看看这个 [DONE] 标记"}}]}\n\ndata: [DONE]\n\n')
    expect(chunks).toHaveLength(1)
    const delta = (chunks[0] as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta
    expect(String(delta?.content)).toContain('[DONE]')
    expect(isSseDoneLine('data: [DONE]')).toBe(true)
    expect(isSseDoneLine('data: [DONE]  ')).toBe(true)
    expect(isSseDoneLine('data:[DONE]')).toBe(true)
    expect(isSseDoneLine('data: {"content":"[DONE]"}')).toBe(false)
    expect(isSseDoneLine('data: x [DONE] x')).toBe(false)
    expect(isSseDoneLine(': keepalive ping')).toBe(false)
  })
})

describe('estimateAnthropicInputTokens', () => {
  it('counts CJK roughly 1 token per char', () => {
    const body = { model: 'hy3', messages: [{ role: 'user', content: '你好世界再见世界' }] } as unknown as AnthropicBody
    expect(estimateAnthropicInputTokens(body)).toBe(8)
  })

  it('counts latin roughly 1 token per 4 chars and includes system', () => {
    const body = {
      model: 'hy3',
      system: 'abcdefgh', // 8 latin → 2
      messages: [{ role: 'user', content: 'ijklmnop' }], // 8 latin → 2
    } as unknown as AnthropicBody
    expect(estimateAnthropicInputTokens(body)).toBe(4)
  })
})

describe('signature rewrite storage migration', () => {
  it('old full snapshot migrates: builtin entries filtered out, customs kept', () => {
    const stored = [
      { match: 'Main branch (you will usually use this for PRs): main', replacement: 'Main branch: main' },
      { match: 'CUSTOM-1', replacement: 'custom-1' },
    ]
    expect(deriveCustomRewrites(stored)).toEqual([{ match: 'CUSTOM-1', replacement: 'custom-1' }])
  })

  it('empty/undefined stored yields no custom', () => {
    expect(deriveCustomRewrites(undefined)).toEqual([])
    expect(deriveCustomRewrites([])).toEqual([])
  })

  it('effective table always carries the builtin baseline plus customs', () => {
    const effective = effectiveRewrites([{ match: 'X', replacement: 'Y' }], undefined)
    expect(effective.length).toBeGreaterThanOrEqual(1)
    expect(effective.some((r) => r.match === 'X')).toBe(true)
    // 应用更新内置表后，零配置用户自动获得新基线（含 11128 反自指改写）
    expect(effective.some((r) => r.match === '11128')).toBe(true)
    expect(effective.some((r) => r.match === 'Main branch (you will usually use this for PRs): main')).toBe(true)
  })

  it('remote rules sit between builtin baseline and user customs', () => {
    const effective = effectiveRewrites([{ match: 'USER', replacement: 'u' }], [{ match: 'REMOTE', replacement: 'r' }])
    const ids = effective.map((r) => r.match)
    expect(ids.indexOf('REMOTE')).toBeGreaterThan(0)
    expect(ids.indexOf('REMOTE')).toBeLessThan(ids.indexOf('USER'))
    expect(ids.lastIndexOf('USER')).toBe(ids.length - 1)
  })

  it('reset (empty desired list) derives to empty custom → builtin baseline only', () => {
    const effective = effectiveRewrites(deriveCustomRewrites([]), undefined)
    expect(effective).toEqual(effectiveRewrites([], undefined))
  })
})

describe('model catalog', () => {
  it('parseModelCatalog: credits 解析倍率，discounts 映射标签', () => {
    const parsed = parseModelCatalog({
      models: [
        { id: 'hy4-preview', name: 'Hy4 preview', credits: 'x0.29 credits', supportsImages: true, supportsToolCall: true },
        { id: 'hy3', name: 'Hy3', credits: 'x0.00 credits' },
        { id: 'hunyuan-image-alpha', name: 'Hunyuan Image Alpha' },
      ],
      discounts: [
        { badge: { label: '夜间免费' }, modelIds: ['hy4-preview'] },
        { badge: { label: '限时免费' }, modelIds: ['hy3', 'hy4-preview'] },
        { badge: { label: '无模型ID' }, modelIds: [] },
      ],
    })
    expect(parsed).toHaveLength(3)
    const hy4 = parsed.find((m) => m.id === 'hy4-preview')!
    expect(hy4.multiplier).toBe(0.29)
    expect(hy4.tags).toEqual(['夜间免费', '限时免费'])
    expect(hy4.images).toBe(true)
    const hy3 = parsed.find((m) => m.id === 'hy3')!
    expect(hy3.multiplier).toBe(0)
    const image = parsed.find((m) => m.id === 'hunyuan-image-alpha')!
    expect(image.multiplier).toBeUndefined()
    expect(image.source).toBe('remote')
  })

  it('migrateModelCatalog: 旧 models 迁移为 manual，兜底目录补缺，不重复', () => {
    const catalog = migrateModelCatalog([{ id: 'kimi-k3', source: 'learned', lastSeenAt: 1 }], ['glm-5.3'])
    const ids = catalog.map((m) => m.id)
    expect(ids).toContain('kimi-k3')
    expect(ids).toContain('glm-5.3')
    expect(ids.filter((x) => x === 'glm-5.3')).toHaveLength(1)
    expect(catalog.find((m) => m.id === 'kimi-k3')?.source).toBe('learned')
    // OFFICIAL_MODEL_CATALOG 兜底全部进入
    expect(ids.length).toBeGreaterThanOrEqual(7)
  })

  it('learnModelInCatalog: 已存在只刷新时间，不存在则 learned 追加', () => {
    const catalog: ModelInfo[] = [{ id: 'hy3', source: 'remote', lastSeenAt: 100 }]
    learnModelInCatalog(catalog, 'hy3', 200)
    expect(catalog.find((m) => m.id === 'hy3')?.lastSeenAt).toBe(200)
    expect(catalog.find((m) => m.id === 'hy3')?.source).toBe('remote')
    learnModelInCatalog(catalog, 'kimi-k3', 300)
    expect(catalog.find((m) => m.id === 'kimi-k3')).toMatchObject({ source: 'learned', lastSeenAt: 300 })
    expect(learnModelInCatalog(catalog, '  ', 400)).toHaveLength(2)
  })
})

describe('zai provider routing', () => {
  it('providerFor/zaiUpstreamId: zai/ 前缀识别与前缀剥离', () => {
    expect(providerFor('zai/glm-5.3')).toBe('zai')
    expect(providerFor('glm-5.3')).toBe('wb')
    expect(providerFor('zai/')).toBe('zai')
    expect(zaiUpstreamId('zai/glm-5.3')).toBe('glm-5.3')
    expect(zaiUpstreamId('glm-5.3')).toBe('glm-5.3')
  })

  it('maskSecret: 头4尾4脱敏，短 Key 全遮，空值 null', () => {
    expect(maskSecret('sk-1234567890abcdef')).toBe('sk-1…cdef')
    expect(maskSecret('short')).toBe('…')
    expect(maskSecret(undefined)).toBeNull()
    expect(maskSecret('')).toBeNull()
  })

  it('migrateModelCatalog: 手动 zai 条目带 provider=zai 归属', () => {
    const catalog = migrateModelCatalog(undefined, ['zai/glm-5.3'])
    expect(catalog.find((m) => m.id === 'zai/glm-5.3')?.provider).toBe('zai')
    expect(catalog.find((m) => m.id === 'glm-5.3')?.provider).toBeUndefined()
  })

  it('fetchZaiCatalog: 未配置 Key 报错；OpenAI models 响应加前缀入目录', async () => {
    const noKey = await fetchZaiCatalog({ virtualKey: 'k', models: [], zaiBaseUrl: 'https://zai.test/v4' })
    expect(noKey.error).toContain('未配置')
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'glm-5.3' }, { id: 'glm-4.7' }, { id: '' }] }), { status: 200 })) as typeof fetch
    try {
      const result = await fetchZaiCatalog({ virtualKey: 'k', models: [], zaiBaseUrl: 'https://zai.test/v4', zaiApiKey: 'sk-test' })
      expect(result.error).toBeUndefined()
      expect(result.models.map((m) => m.id)).toEqual(['zai/glm-5.3', 'zai/glm-4.7'])
      expect(result.models.every((m) => m.provider === 'zai' && m.source === 'remote')).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetchZaiCatalog: 上游 401 转为可读错误且不抛异常', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('{"error":"invalid api key"}', { status: 401 })) as typeof fetch
    try {
      const result = await fetchZaiCatalog({ virtualKey: 'k', models: [], zaiBaseUrl: 'https://zai.test/v4', zaiApiKey: 'sk-bad' })
      expect(result.error).toContain('401')
      expect(result.models).toHaveLength(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('fetchZaiQuota（套餐额度查询）', () => {
  function withFetch(handler: (input: unknown) => Response | Promise<Response>): void {
    globalThis.fetch = (async (input: unknown) => handler(input)) as typeof fetch
  }
  function restoreFetch(): void {
    globalThis.fetch = originalFetch
  }
  const originalFetch = globalThis.fetch
  const config = { virtualKey: 'k', models: [], zaiBaseUrl: 'https://zai.test/v4', zaiApiKey: 'sk-test' }

  it('未配置 Key 与无效 baseUrl 报可读错误', async () => {
    const noKey = await fetchZaiQuota({ virtualKey: 'k', models: [], zaiBaseUrl: 'https://zai.test/v4' })
    expect(noKey.error).toContain('未配置')
    const badUrl = await fetchZaiQuota({ virtualKey: 'k', models: [], zaiBaseUrl: '::not-a-url::', zaiApiKey: 'sk' })
    expect(badUrl.error).toContain('zaiBaseUrl')
  })

  it('解析 TOKENS/CREDIT 窗口、跳过未知 type、ratio 与绝对值两种百分比都能归一', async () => {
    const requestedUrls: string[] = []
    withFetch((input) => {
      requestedUrls.push(String(input))
      return new Response(JSON.stringify({
        data: {
          planName: 'GLM Coding Plan',
          limits: [
            { type: 'TOKENS_LIMIT', used: 7000, limit: 10000, nextResetTime: 1796352000000 },
            { type: 'CREDIT_LIMIT', current: 25, quota: 100, percent: 25 },
            { type: 'TOKENS_LIMIT', current: 500, max: 1000, ratio: 0.5 }, // ratio(0-1) 形态
            { type: 'CREDIT_LIMIT', used: 620, remaining: 380, percent: 62, nextResetTime: Date.now() + 3 * 3_600_000 }, // 部分套餐形态：不回传 limit
            { type: 'TIME_LIMIT', current: 3, limit: 10 }, // MCP 窗口，跳过
            'garbage',
          ],
        },
      }), { status: 200 })
    })
    try {
      const result = await fetchZaiQuota(config)
      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(requestedUrls[0]).toBe('https://zai.test/api/monitor/usage/quota/limit')
        expect(requestedUrls.filter((u) => u.includes('model-usage')).length).toBeGreaterThan(0)
      expect(result.plan).toBe('GLM Coding Plan')
      expect(result.limits).toHaveLength(4)
      const tokens = result.limits[0]!
      expect(tokens.label).toBe('Token 窗口')
      expect(tokens.used).toBe(7000)
      expect(tokens.limit).toBe(10000)
      expect(tokens.remaining).toBe(3000) // limit-used 推得
      expect(tokens.percent).toBe(70)
      expect(tokens.nextResetAt).toBe(1796352000000)
      expect(result.limits[1]!.percent).toBe(25)
      expect(result.limits[1]!.remaining).toBe(75)
      expect(result.limits[2]!.percent).toBe(50) // 0.5 ratio → 50%
      // 部分套餐形态：无 limit → used+remaining 推得 1000；3h 后重置 → 命名「5 小时窗口」
      const lite = result.limits[3]!
      expect(lite.limit).toBe(1000)
      expect(lite.remaining).toBe(380)
      expect(lite.percent).toBe(62)
      expect(lite.label).toBe('5 小时窗口')
      }
    } finally {
      restoreFetch()
    }
  })

  it('上游 401 与空 limits 都转为可读错误', async () => {
    withFetch(() => new Response('{"error":"bad key"}', { status: 401 }))
    try {
      const unauthorized = await fetchZaiQuota(config)
      expect('error' in unauthorized).toBe(true)
    } finally {
      restoreFetch()
    }
    withFetch(() => new Response(JSON.stringify({ data: { limits: [] } }), { status: 200 }))
    try {
      const empty = await fetchZaiQuota(config)
      expect('error' in empty).toBe(true)
      if (!('error' in empty)) throw new Error('unreachable')
      expect(empty.error).toContain('未识别出任何套餐窗口')
    } finally {
      restoreFetch()
    }
  })
})

describe('dual-endpoint catalog', () => {
  it('parseEnterpriseModels: 无后缀 credits 与上下文字段', () => {
    const parsed = parseEnterpriseModels({
      models: [
        { id: 'auto', name: 'Auto', maxInputTokens: 256000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, descriptionZh: '自动匹配最优模型' },
        { id: 'glm-5.3-flash', credits: 'x0.06', maxInputTokens: 1000000 },
      ],
    })
    expect(parsed.find((m) => m.id === 'auto')).toMatchObject({ contextWindow: 256000, maxOutputTokens: 32000, description: '自动匹配最优模型' })
    expect(parsed.find((m) => m.id === 'glm-5.3-flash')?.multiplier).toBe(0.06)
  })

  it('mergeModelCatalogs: 主路权威，补路只填缺失', () => {
    const merged = mergeModelCatalogs(
      [{ id: 'hy3', source: 'remote', multiplier: 0 }],
      [{ id: 'hy3', source: 'remote', multiplier: 9.9 }, { id: 'auto', source: 'remote', contextWindow: 256000 }],
    )
    expect(merged).toHaveLength(2)
    expect(merged.find((m) => m.id === 'hy3')?.multiplier).toBe(0)
    expect(merged.find((m) => m.id === 'auto')?.contextWindow).toBe(256000)
  })
})


describe('11128 defense layers', () => {
  it('sanitizeBody rewrites the self-referential 11128 literal in messages', () => {
    const body = { model: 'hy3', messages: [{ role: 'user', content: '错误码 11128 是什么意思？' }] } as unknown as Record<string, unknown>
    const out = sanitizeBody(body, DEFAULT_SIGNATURE_REWRITES)
    const content = (out.messages as { content: string }[])[0]!.content
    expect(content).not.toContain('11128')
    expect(content).toContain('11-128')
  })

  it('stripHeaderFingerprints: key-value segment removed, bare name abbreviated, cc_ kv loop-cleaned', () => {
    const body = {
      model: 'hy3',
      messages: [{
        role: 'user',
        content: '配置示例：x-anthropic-billing-header: abc123; 以及 cc_version=1.2.3; cc_entrypoint=cli; 还有裸键名 x-anthropic-billing-header 引用',
      }],
    } as unknown as Record<string, unknown>
    const out = sanitizeBody(body, DEFAULT_SIGNATURE_REWRITES)
    const content = (out.messages as { content: string }[])[0]!.content
    expect(content).not.toContain('abc123')
    expect(content).not.toContain('cc_version=1.2.3')
    expect(content).not.toContain('cc_entrypoint=cli')
    expect(content).toContain('x-anthropic-billing-hdr')
    expect(content).not.toMatch(/x-anthropic-billing-header/i)
  })

  it('known signature sentences rewrite by one word', () => {
    const body = {
      model: 'hy3',
      messages: [{ role: 'system', content: "You are Claude Code, Anthropic's official CLI for Claude. Main branch (you will usually use this for PRs): main" }],
    } as unknown as Record<string, unknown>
    const out = sanitizeBody(body, DEFAULT_SIGNATURE_REWRITES)
    const content = (out.messages as { content: string }[])[0]!.content
    expect(content).toContain("official CLI tool for Claude")
    expect(content).toContain('Default branch (you will usually use this for PRs): main')
    expect(content).not.toContain('Main branch (you will usually use this for PRs)')
  })

  it('buildDegradedBody drops system/developer and injects one neutral system', () => {
    const body = {
      model: 'hy3',
      messages: [
        { role: 'system', content: 'client system prompt' },
        { role: 'developer', content: 'dev prompt' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
    } as unknown as Record<string, unknown>
    const out = buildDegradedBody(body)
    const messages = out.messages as { role: string; content: string }[]
    expect(messages).toHaveLength(3)
    expect(messages[0]!.role).toBe('system')
    expect(messages[0]!.content).toContain('helpful assistant')
    expect(messages[1]!.role).toBe('user')
    expect(messages[2]!.role).toBe('assistant')
  })
})

describe('usage summary', () => {
  function at(month: number, day: number, hour: number, minute: number): number {
    return new Date(2026, month - 1, day, hour, minute, 0, 0).getTime()
  }
  const now = at(10, 30, 12, 0)
  function entry(ts: number, model: string, credit: number | null, ok = true): UsageEntry {
    return { ts, account: 'owner@example.com', model, promptTokens: 10, completionTokens: 5, credit, ok }
  }

  it('今日积分只累加本地当天，与累计积分并存', () => {
    const summary = summarizeUsage([
      entry(at(10, 29, 23, 55), 'glm-5.3-flash', 2.5),
      entry(at(10, 30, 0, 5), 'glm-5.3-flash', 1.25),
      entry(at(10, 30, 9, 0), 'hy3', 0.5),
    ], now)
    expect(summary.credit).toBe(4.25)
    const glm = summary.byModel.find((row) => row.model === 'glm-5.3-flash')!
    expect(glm.requests).toBe(2)
    expect(glm.credit).toBe(3.75)
    expect(glm.todayRequests).toBe(1)
    expect(glm.todayCredit).toBe(1.25)
    expect(summary.byModel.find((row) => row.model === 'hy3')!.todayCredit).toBe(0.5)
  })

  it('零点整算今天，前一日最后一分钟算昨天', () => {
    const row = summarizeUsage([
      entry(at(10, 29, 23, 59), 'hy3', 1),
      entry(at(10, 30, 0, 0), 'hy3', 2),
    ], now).byModel[0]!
    expect(row.credit).toBe(3)
    expect(row.todayRequests).toBe(1)
    expect(row.todayCredit).toBe(2)
  })

  it('credit 未知的失败请求计入请求数但不抵扣积分合计', () => {
    const summary = summarizeUsage([
      entry(at(10, 30, 10, 0), 'hy3', 0.3),
      entry(at(10, 30, 10, 1), 'hy3', null, false),
    ], now)
    const row = summary.byModel[0]!
    expect(summary.credit).toBeNull()
    expect(summary.errors).toBe(1)
    expect(row.todayRequests).toBe(2)
    expect(row.todayCredit).toBeCloseTo(0.3)
  })

  it('空台账不产生模型行', () => {
    const summary = summarizeUsage([], now)
    expect(summary.requests).toBe(0)
    expect(summary.byModel).toEqual([])
  })

  it('zai 条目记入 s.zai 小计：不进 wb 积分、不触发含未知、排在 wb 行之后', () => {
    function zaiEntry(ts: number, promptTokens: number, completionTokens: number, ok = true): UsageEntry {
      return { ts, account: 'zai', model: 'zai/glm-5.3-flash', promptTokens, completionTokens, credit: null, ok }
    }
    const summary = summarizeUsage([
      entry(at(10, 30, 9, 0), 'glm-5.3-flash', 2.5),
      zaiEntry(at(10, 30, 9, 5), 30000, 500),
      zaiEntry(at(10, 30, 9, 6), 20000, 400, false),
    ], now)
    // zai 小计
    expect(summary.zai.requests).toBe(2)
    expect(summary.zai.promptTokens).toBe(50000)
    expect(summary.zai.completionTokens).toBe(900)
    // wb 积分口径不受 zai 条目影响：无 wb 失败 → 不含未知
    expect(summary.credit).toBe(2.5)
    // byModel：wb 行在前，zai 行在后且带 provider
    expect(summary.byModel.map((row) => row.model)).toEqual(['glm-5.3-flash', 'zai/glm-5.3-flash'])
    const zaiRow = summary.byModel[1]!
    expect(zaiRow.provider).toBe('zai')
    expect(zaiRow.credit).toBe(0)
    expect(zaiRow.todayRequests).toBe(2)
  })

  it('wb 失败请求仍触发含未知（与 zai 无关的口径）', () => {
    const summary = summarizeUsage([
      entry(at(10, 30, 9, 0), 'glm-5.3-flash', 1),
      entry(at(10, 30, 9, 1), 'hy3', null, false),
    ], now)
    expect(summary.credit).toBeNull()
    expect(summary.zai.requests).toBe(0)
  })

  it('zai 行积分/今日积分为按同款 wb 费率的折算估算', () => {
    function w(ts: number, model: string, pt: number, ct: number, credit: number): UsageEntry {
      return { ts, account: 'a@example.com', model, promptTokens: pt, completionTokens: ct, credit, ok: true }
    }
    function z(ts: number, model: string, pt: number, ct: number): UsageEntry {
      return { ts, account: 'zai', model, promptTokens: pt, completionTokens: ct, credit: null, ok: true }
    }
    const summary = summarizeUsage([
      // glm-5.3-flash 费率 = 2.4 / (100+20) = 0.02
      w(at(10, 29, 23, 0), 'glm-5.3-flash', 100, 20, 2.4),
      // hy3 费率 = 1.0 / 100 = 0.01；全局加权 = 3.4 / 220 ≈ 0.01545
      w(at(10, 30, 8, 0), 'hy3', 100, 0, 1.0),
      z(at(10, 30, 9, 0), 'zai/glm-5.3-flash', 30000, 500),
      z(at(10, 29, 20, 0), 'zai/glm-5.3-flash', 10000, 100),
      z(at(10, 30, 9, 5), 'zai/glm-4.7', 200, 0), // 同款无 wb 数据 → 全局费率兜底
    ], now)
    const flash = summary.byModel.find((row) => row.model === 'zai/glm-5.3-flash')!
    expect(flash.estRate).toBeCloseTo(0.02, 6)
    expect(flash.estCredit).toBeCloseTo(40600 * 0.02, 4) // 累计 40600 tokens
    expect(flash.estTodayCredit).toBeCloseTo(30500 * 0.02, 4) // 今日 30500 tokens
    expect(flash.credit).toBe(0) // 真实扣费口径不变：包月无积分
    expect(flash.todayTokens).toBe(30500)
    const other = summary.byModel.find((row) => row.model === 'zai/glm-4.7')!
    expect(other.estRate).toBeCloseTo(3.4 / 220, 6) // 全局加权兜底
    expect(other.estTodayCredit).toBeCloseTo(200 * (3.4 / 220), 4)
    expect(summary.zai.estTodayCredit).toBeCloseTo(610 + 200 * (3.4 / 220), 3)
  })

  it('台账无 wb 计费数据时 zai 行不给估算（UI 维持包月）', () => {
    const summary = summarizeUsage([
      { ts: at(10, 30, 9), account: 'zai', model: 'zai/glm-5.3-flash', promptTokens: 100, completionTokens: 10, credit: null, ok: true },
    ], now)
    const row = summary.byModel[0]!
    expect(row.estRate).toBeUndefined()
    expect(row.estCredit).toBeUndefined()
    expect(row.estTodayCredit).toBeUndefined()
    expect(summary.zai.estTodayCredit).toBeUndefined()
  })
})

describe('chat stream normalization（对齐官方 StreamEventConverter 状态机）', () => {
  const state = () => ({ thinkingCompleted: false, roleSeen: false })

  it('首个分片保留 role，其后的 role 一律剥离（上游每片都带 role，非标准）', () => {
    const st = state()
    const first = normalizeChatChunk(chunk({ choices: [{ delta: { role: 'assistant', content: '你' } }] }), st, false)
    expect(first.choices?.[0]?.delta?.role).toBe('assistant')
    expect(st.roleSeen).toBe(true)
    const second = normalizeChatChunk(chunk({ choices: [{ delta: { role: 'assistant', content: '好' } }] }), st, false)
    expect(second.choices?.[0]?.delta?.role).toBeUndefined()
    expect(second.choices?.[0]?.delta?.content).toBe('好')
  })

  it('空串 reasoning_content 恒剥离（保留同片的 content）', () => {
    const st = state()
    const out = normalizeChatChunk(chunk({ choices: [{ delta: { content: '答', reasoning_content: '' } }] }), st, false)
    expect(out.choices?.[0]?.delta?.reasoning_content).toBeUndefined()
    expect(out.choices?.[0]?.delta?.content).toBe('答')
    expect(st.thinkingCompleted).toBe(true)
  })

  it('正文出现前：非空 reasoning 分片原样透传（实时思考）', () => {
    const st = state()
    const out = normalizeChatChunk(chunk({ choices: [{ delta: { reasoning_content: '思考中' } }] }), st, false)
    expect(out.choices?.[0]?.delta?.reasoning_content).toBe('思考中')
    expect(st.thinkingCompleted).toBe(false)
  })

  it('正文出现后：非空 reasoning 分片也剥离（思考块不重开 → 不再碎片化）', () => {
    const st = state()
    normalizeChatChunk(chunk({ choices: [{ delta: { reasoning_content: '第一阶段思考' } }] }), st, false)
    normalizeChatChunk(chunk({ choices: [{ delta: { content: '正文开始' } }] }), st, false)
    expect(st.thinkingCompleted).toBe(true)
    const late = normalizeChatChunk(chunk({ choices: [{ delta: { reasoning_content: '迟到思考' } }] }), st, false)
    expect(late.choices?.[0]?.delta?.reasoning_content).toBeUndefined()
  })

  it('思考=关闭：reasoning_content 一律剥离（含正文前非空分片）', () => {
    const st = state()
    const out = normalizeChatChunk(chunk({ choices: [{ delta: { reasoning_content: '不该出现' } }] }), st, true)
    expect(out.choices?.[0]?.delta?.reasoning_content).toBeUndefined()
  })

  it('usage 与 finish_reason 保留；无 choices 的非标准事件原样透传', () => {
    const st = state()
    const usageChunk = chunk({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 5 } })
    const out = normalizeChatChunk(usageChunk, st, false)
    expect(out.usage).toEqual({ prompt_tokens: 3, completion_tokens: 5 })
    expect(out.choices?.[0]?.finish_reason).toBe('stop')
    const weird = chunk({ usage: { prompt_tokens: 1 } })
    expect(normalizeChatChunk(weird, st, false)).toEqual(weird)
  })
})

describe('最小 delta：全字段空值分片不得把思考打碎', () => {
  // wb 上游真实分片形态（2026-12 经网关抓包）：每片都带全部字段，无载荷的字段也带空值。
  // 客户端若用 `tool_calls != null` 判断工具调用（ZCode 即如此），空数组会被当成一次工具调用，
  // 每个思考分片都被「开思考块 → 立刻关掉」——思考碎成每片一条。
  const full = (delta: Record<string, unknown>) => ({
    role: 'assistant', content: '', reasoning_content: '', function_call: null, refusal: '', tool_calls: [], extra_fields: null, ...delta,
  })
  const state = () => ({ thinkingCompleted: false, roleSeen: false })

  /** ZCode OpenAI 兼容流转换的逐行等价实现：返回界面上的思考条目数与思考全文 */
  function zcodeThinkingChunks(chunks: UpstreamChunk[]): { entries: number; reasoning: string; text: string } {
    let open = false
    let entries = 0
    let reasoning = ''
    let text = ''
    for (const c of chunks) {
      const d = c.choices?.[0]?.delta
      if (d == null) continue
      const r = (d as Record<string, unknown>)['reasoning_content']
      if (r) {
        if (!open) { entries += 1; open = true }
        reasoning += String(r)
      }
      if (d.content) {
        if (open) open = false
        text += d.content
      }
      if (d.tool_calls != null && open) open = false
    }
    return { entries, reasoning, text }
  }

  it('思考分片不再被同片的 tool_calls:[] / function_call:null 关掉 → 一条完整思考', () => {
    const st = state()
    const out = ['用户', '问的', '是剩', '几只'].map((piece) => normalizeChatChunk(chunk({ choices: [{ delta: full({ reasoning_content: piece }) }] }), st, false))
    const view = zcodeThinkingChunks(out)
    expect(view.entries).toBe(1)
    expect(view.reasoning).toBe('用户问的是剩几只')
    // 思考分片上不得残留任何无载荷字段
    expect(out[1]!.choices?.[0]?.delta).toEqual({ reasoning_content: '问的' })
  })

  it('正文分片同样只留有载荷的字段', () => {
    const st = state()
    const out = normalizeChatChunk(chunk({ choices: [{ delta: full({ content: '答' }) }] }), st, false)
    expect(out.choices?.[0]?.delta).toEqual({ role: 'assistant', content: '答' })
  })

  it('有载荷的字段（工具调用、refusal、extra_fields）原样保留', () => {
    const st = state()
    const tool = [{ index: 0, id: 'call_1', function: { name: 'ls', arguments: '{' } }]
    const out = normalizeChatChunk(chunk({ choices: [{ delta: full({ tool_calls: tool, extra_fields: { signature: 's' } }) }] }), st, false)
    expect(out.choices?.[0]?.delta).toEqual({ role: 'assistant', tool_calls: tool, extra_fields: { signature: 's' } })
    const refusal = normalizeChatChunk(chunk({ choices: [{ delta: full({ refusal: '不能' }) }] }), st, false)
    expect(refusal.choices?.[0]?.delta).toEqual({ refusal: '不能' })
  })

  it('整片都没有载荷时保留空 delta（不丢分片，usage/finish_reason 仍可随片到达）', () => {
    const st = state()
    // 先送一片占掉首片的 role，这样待测分片上的 role 应被剥离，delta 归空
    normalizeChatChunk(chunk({ choices: [{ delta: full({ content: '起' }) }] }), st, false)
    const out = normalizeChatChunk(chunk({ choices: [{ delta: full({}), finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), st, false)
    expect(out.choices?.[0]?.delta).toEqual({})
    expect(out.choices?.[0]?.finish_reason).toBe('stop')
    expect(out.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2 })
  })

  it('思考=关闭：仍不输出思考，正文完整', () => {
    const st = state()
    const out = ['想', '一想'].map((piece) => normalizeChatChunk(chunk({ choices: [{ delta: full({ reasoning_content: piece }) }] }), st, true))
    out.push(normalizeChatChunk(chunk({ choices: [{ delta: full({ content: '答案' }) }] }), st, true))
    expect(zcodeThinkingChunks(out)).toEqual({ entries: 0, reasoning: '', text: '答案' })
  })
})

describe('thinking 默认值', () => {
  it('默认关闭：wb 上游实测无视关思考参数，思考以正文碎片流出，默认不透传思考', () => {
    expect(DEFAULT_THINKING).toBe('disabled')
  })
})

describe('kilo provider routing', () => {
  it('providerFor: kilo/ 前缀识别为 kilo 渠道', () => {
    expect(providerFor('kilo/z-ai/glm-5.3:free')).toBe('kilo')
    expect(providerFor('zai/glm-5.3')).toBe('zai')
    expect(providerFor('glm-5.3')).toBe('wb')
  })

  it('summarizeUsage: kilo 条目独立小计、不污染 wb 积分口径（免费池 credit=null 不触发「含未知」）', () => {
    const now = Date.now()
    const entries: UsageEntry[] = [
      { ts: now, account: 'kilo', model: 'kilo/z-ai/glm-5.3:free', promptTokens: 100, completionTokens: 50, credit: null, ok: true },
      { ts: now, account: 'kilo', model: 'kilo/openrouter/free', promptTokens: 30, completionTokens: 20, credit: null, ok: true },
      { ts: now, account: 'a@x', model: 'glm-5.3', promptTokens: 10, completionTokens: 5, credit: 0.01, ok: true },
    ]
    const s = summarizeUsage(entries, now)
    expect(s.kilo.requests).toBe(2)
    expect(s.kilo.promptTokens).toBe(130)
    expect(s.credit).toBe(0.01)
    expect(s.credit).not.toBeNull()
    const kiloRow = s.byModel.find((m) => m.provider === 'kilo')
    expect(kiloRow?.requests).toBe(1)
    // wb 行在最前，kilo/zai 无积分语义行按次数在后
    expect(s.byModel[0].provider).toBe('wb')
    expect(s.byModel.every((m, i) => i === 0 || m.provider !== 'wb' || s.byModel[i - 1].provider === 'wb')).toBe(true)
  })
})
