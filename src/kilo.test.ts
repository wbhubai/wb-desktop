import { describe, expect, it } from 'vitest'
import {
  KILO_MODEL_PREFIX,
  deriveKiloFirstPick,
  fetchKiloCatalog,
  kiloCatalogEntry,
  kiloEffortMenu,
  kiloModelHint,
  kiloReasoningPatch,
  kiloUpstreamId,
  normalizeKiloChunk,
  normalizeKiloErrorBody,
  probeKiloPool,
} from './core/kilo.ts'
import type { ModelInfo } from '../gateway.ts'

/** 临时替换 globalThis.fetch（与 gateway.test.ts 的 fetchZaiCatalog 同款套路） */
function withFetch(impl: () => Promise<Response>): void {
  globalThis.fetch = (async () => impl()) as typeof fetch
}
function restoreFetch(original: typeof fetch): void {
  globalThis.fetch = original
}

const LISTING_ROW = {
  id: 'z-ai/glm-5.3:free',
  name: 'GLM 5.3',
  isFree: true,
  context_length: 1048576,
  top_provider: { context_length: 1048576, max_completion_tokens: 32768 },
  architecture: { input_modalities: ['text', 'image'] },
  supported_parameters: ['max_tokens', 'tools', 'reasoning'],
}

describe('kilo listing', () => {
  it('kiloCatalogEntry: isFree 过滤 + 字段映射 + kilo/ 前缀', () => {
    const entry = kiloCatalogEntry(LISTING_ROW)
    expect(entry).not.toBeNull()
    expect(entry!.id).toBe('kilo/z-ai/glm-5.3:free')
    expect(entry!.provider).toBe('kilo')
    expect(entry!.source).toBe('remote')
    expect(entry!.contextWindow).toBe(1048576)
    expect(entry!.maxOutputTokens).toBe(32768)
    expect(entry!.images).toBe(true)
    expect(entry!.toolCall).toBe(true)
    expect(entry!.tags).toContain('免费')
  })

  it('kiloCatalogEntry: 非免费/空 id 拒绝', () => {
    expect(kiloCatalogEntry({ ...LISTING_ROW, isFree: false })).toBeNull()
    expect(kiloCatalogEntry({ ...LISTING_ROW, id: '' })).toBeNull()
    expect(kiloCatalogEntry({ ...LISTING_ROW, isFree: 'true' })).toBeNull()
  })

  it('fetchKiloCatalog: isFree 切片 + 去重 + 非 data 数组报错', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [LISTING_ROW, LISTING_ROW, { id: 'openrouter/free', isFree: true }] }), { status: 200 })) as typeof fetch
    try {
      const result = await fetchKiloCatalog('https://kilo.test/api/v1')
      expect(result.error).toBeUndefined()
      expect(result.models.map((m) => m.id)).toEqual(['kilo/z-ai/glm-5.3:free', 'kilo/openrouter/free'])
      expect(result.models.every((m) => m.provider === 'kilo' && m.source === 'remote')).toBe(true)
    } finally {
      restoreFetch(originalFetch)
    }
  })

  it('fetchKiloCatalog: HTTP 500 与变形响应都转为 error 不抛异常', async () => {
    const originalFetch = globalThis.fetch
    try {
      withFetch(async () => new Response('boom', { status: 500 }))
      const bad = await fetchKiloCatalog('https://kilo.test/api/v1')
      expect(bad.error).toContain('500')
      expect(bad.models).toHaveLength(0)
      withFetch(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }))
      const shaped = await fetchKiloCatalog('https://kilo.test/api/v1')
      expect(shaped.error).toContain('data')
      expect(shaped.models).toHaveLength(0)
    } finally {
      restoreFetch(originalFetch)
    }
  })
})

describe('kilo effort menu', () => {
  it('默认菜单含 off；强制思考家族与自动路由不含 off', () => {
    expect(kiloEffortMenu('z-ai/glm-5.3:free').offable).toBe(true)
    expect(kiloEffortMenu('stepfun/step-3:free').offable).toBe(false)
    expect(kiloEffortMenu('liquid/lfm:free').offable).toBe(false)
    expect(kiloEffortMenu('kilo-auto/free').offable).toBe(false)
    expect(kiloEffortMenu('openrouter/free').offable).toBe(false)
  })

  it('kiloReasoningPatch: minimal/none 方向正确（最少思考而非最多）', () => {
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', 'minimal', false)).toEqual({ reasoning: { effort: 'low' } })
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', 'none', false)).toEqual({ reasoning: { enabled: false } })
    // 不可关模型上 none/minimal → low（最少思考），而非默认 high（方向反转的回退）
    expect(kiloReasoningPatch('kilo-auto/free', 'none', false)).toEqual({ reasoning: { effort: 'low' } })
    expect(kiloReasoningPatch('kilo-auto/free', 'minimal', false)).toEqual({ reasoning: { effort: 'low' } })
  })

  it('kiloReasoningPatch: 客户端 reasoning:{effort} 对象档位不被静默丢弃', () => {
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', { effort: 'low' }, false)).toEqual({ reasoning: { effort: 'low' } })
  })

  it('kiloReasoningPatch: 档位透传 / off 映射 enabled:false / 不可关时关闭意图统一降为 low', () => {
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', 'low', false)).toEqual({ reasoning: { effort: 'low' } })
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', 'disabled', false)).toEqual({ reasoning: { enabled: false } })
    // 不可关模型：任何关闭意图（显式 off/disabled/none、全局开关）→ 最低档 low——
    // 给默认 high 只会拉长首包等待，与抑制思考的意图背道而驰
    expect(kiloReasoningPatch('stepfun/step-3:free', 'disabled', false)).toEqual({ reasoning: { effort: 'low' } })
    expect(kiloReasoningPatch('liquid/lfm:free', 'off', false)).toEqual({ reasoning: { effort: 'low' } })
    expect(kiloReasoningPatch('kilo-auto/free', undefined, true)).toEqual({ reasoning: { effort: 'low' } })
    // 全局思考=关闭 + 可关模型 → off
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', undefined, true)).toEqual({ reasoning: { enabled: false } })
    // 非法档位（ZCode 可能发 xhigh/minimal）→ 菜单默认
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', 'xhigh', false)).toEqual({ reasoning: { effort: 'high' } })
    // 无任何意愿 → 默认
    expect(kiloReasoningPatch('z-ai/glm-5.3:free', undefined, false)).toEqual({ reasoning: { effort: 'high' } })
  })
})

describe('kilo error envelope', () => {
  it('PAID_MODEL_AUTH_REQUIRED 转为「不在免费池」可读消息', () => {
    const body = JSON.stringify({ error: { code: 'PAID_MODEL_AUTH_REQUIRED', message: 'Not found', metadata: {} } })
    const out = normalizeKiloErrorBody(body)
    expect(out).toContain('不在 Kilo 免费池')
    expect(out).toContain('凭据')
  })

  it('metadata.raw 内嵌 JSON 与 provider_name 并入消息', () => {
    const body = JSON.stringify({
      error: { code: 'X', message: 'upstream error', metadata: { provider_name: 'dash', raw: JSON.stringify({ error: { message: 'quota exceeded internally' } }) } },
    })
    const out = normalizeKiloErrorBody(body)
    expect(out).toContain('upstream error')
    expect(out).toContain('provider: dash')
    expect(out).toContain('quota exceeded internally')
  })

  it('审核拦截措辞保留原样（由上层按 invalid_request 归类）', () => {
    const body = JSON.stringify({ error: { code: 'CONTENT_FLAGGED', message: 'request flagged by moderation' } })
    expect(normalizeKiloErrorBody(body)).toContain('flagged')
  })

  it('非 JSON 原样返回', () => {
    expect(normalizeKiloErrorBody('<html>502</html>')).toBe('<html>502</html>')
  })
})

describe('kilo stream chunk dialect', () => {
  it('delta.reasoning 映射为 reasoning_content（翻译器只认后者）', () => {
    const chunk = { choices: [{ delta: { reasoning: 'thinking…' } }] }
    const out = normalizeKiloChunk(chunk) as { choices: { delta: Record<string, unknown> }[] }
    expect(out.choices[0].delta['reasoning_content']).toBe('thinking…')
    expect(out.choices[0].delta['reasoning']).toBeUndefined()
  })

  it('无 reasoning / 已有 reasoning_content 时原样返回', () => {
    expect(normalizeKiloChunk({ choices: [{ delta: { content: 'hi' } }] })).toEqual({ choices: [{ delta: { content: 'hi' } }] })
    const hasBoth = { choices: [{ delta: { reasoning: 'a', reasoning_content: 'b' } }] }
    expect(normalizeKiloChunk(hasBoth)).toBe(hasBoth)
    expect(normalizeKiloChunk(null)).toBeNull()
  })
})

describe('kilo prefix hygiene', () => {
  it('kiloUpstreamId 剥前缀；KILO_MODEL_PREFIX 常量稳定', () => {
    expect(kiloUpstreamId('kilo/z-ai/glm-5.3:free')).toBe('z-ai/glm-5.3:free')
    expect(kiloUpstreamId('glm-5.3')).toBe('glm-5.3')
    expect(KILO_MODEL_PREFIX).toBe('kilo/')
  })
})

describe('kilo model hints（静态层：只表达稳定语义的排除与缺陷标注，首选由推导层给出）', () => {
  it('自动路由排除 / 需带 tools / 别名 / 单模型缺陷 / 默认无备注；容忍带前缀的完整 id', () => {
    expect(kiloModelHint('kilo-auto/free')).toEqual({ pick: 'avoid', note: '自动路由 · 落点抽奖（不建议 agent 日常）' })
    expect(kiloModelHint('openrouter/free')).toEqual({ pick: 'avoid', note: '自动路由 · 落点抽奖（不建议 agent 日常）' })
    expect(kiloModelHint('scaledown/qwen3-235b:free')).toEqual({ pick: null, note: '必须带 tools 数组（纯聊天 400）' })
    expect(kiloModelHint('openrouter/toolcall-x:free')).toEqual({ pick: null, note: '必须带 tools 数组（纯聊天 400）' })
    expect(kiloModelHint('~z-ai/glm-latest:free')).toEqual({ pick: null, note: '别名 · 与去 ~ 模型同上游' })
    expect(kiloModelHint('nvidia/nemotron-3-ultra-550b-a55b:free')).toEqual({ pick: null, note: '上游路由损坏（400），暂不可用' })
    expect(kiloModelHint('nvidia/nemotron-3.5-lightning:free')).toEqual({ pick: null, note: '思考消耗大：小 max_tokens 下正文易为空' })
    expect(kiloModelHint('stealth/glyph-cluster')).toEqual({ pick: null, note: '' })
    expect(kiloModelHint('moonshotai/kimi-k2:free')).toEqual({ pick: null, note: '' })
  })
})

describe('deriveKiloFirstPick（首选推导：从清单数据计算，随每次拉取自动更新）', () => {
  const entry = (id: string, contextWindow?: number): ModelInfo => ({
    id,
    name: id,
    contextWindow,
    images: false,
    toolCall: true,
    tags: ['免费'],
    source: 'remote',
    provider: 'kilo',
  })

  it('空清单 → null', () => {
    expect(deriveKiloFirstPick([])).toBeNull()
  })

  it('排除自动路由抽奖：全是 avoid → null', () => {
    expect(deriveKiloFirstPick([entry('kilo-auto/free', 999000), entry('openrouter/free', 500000)])).toBeNull()
  })

  it('排除抽奖后按上下文降序取第一；并列按 id 稳定排序', () => {
    const pool = [
      entry('kilo-auto/free', 999000),
      entry('stealth/glyph-cluster', 256000),
      entry('prime-intellect/intellect-4:free', 1049000),
      entry('upstage/solar-mini-4-5-free', 524000),
    ]
    expect(deriveKiloFirstPick(pool)?.id).toBe('prime-intellect/intellect-4:free')
    expect(deriveKiloFirstPick([entry('b/b', 1000), entry('a/a', 1000)])?.id).toBe('a/a')
  })

  it('无上下文数据的排在有数据的之后', () => {
    expect(deriveKiloFirstPick([entry('a/none'), entry('b/known', 1000)])?.id).toBe('b/known')
  })
})

describe('kilo pool probe', () => {
  it('probeKiloPool: 200 → ok:true + 延迟 + 模型；429 → ok:false + status；网络异常 → ok:false + 可读 error', async () => {
    const originalFetch = globalThis.fetch
    try {
      withFetch(async () => new Response('{"choices":[{"message":{"content":"pong"}}]}', { status: 200 }))
      const ok = await probeKiloPool('https://kilo.test/api/v1', 'z-ai/glm-5.3:free')
      expect(ok.ok).toBe(true)
      expect(ok.status).toBe(200)
      expect(typeof ok.latencyMs).toBe('number')
      expect(ok.model).toBe('z-ai/glm-5.3:free')

      withFetch(async () => new Response('{"error":{"code":"rate_limited","message":"slow down"}}', { status: 429 }))
      const limited = await probeKiloPool('https://kilo.test/api/v1', 'z-ai/glm-5.3:free')
      expect(limited.ok).toBe(false)
      expect(limited.status).toBe(429)
      expect(limited.error).toContain('slow down')

      withFetch(async () => { throw new Error('connect ECONNREFUSED') })
      const down = await probeKiloPool('https://kilo.test/api/v1', 'z-ai/glm-5.3:free')
      expect(down.ok).toBe(false)
      expect(down.status).toBeNull()
      expect(down.error).toContain('ECONNREFUSED')
    } finally {
      restoreFetch(originalFetch)
    }
  })
})
