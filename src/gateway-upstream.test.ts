/**
 * upstreamCall / gatewayConfig 的端到端行为：只替换全局 fetch 和 home 目录
 * （gateway.json 落在临时目录），不打真实上游。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const START = new Date('2026-11-10T09:00:00').getTime()

const savedEnv = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
let home: string
let fetchCalls: string[]

const account = { id: 'a1', email: 'a1@x.com', access_token: 'token-a1', variant: 'cn' }

async function importGateway() {
  vi.resetModules()
  return await import('./gateway.ts')
}

beforeEach(async () => {
  const testRoot = path.join(process.env['LOCALAPPDATA'] ?? os.tmpdir(), 'wb-desktop-tests')
  await mkdir(testRoot, { recursive: true })
  home = await mkdtemp(path.join(testRoot, 'wb-gw-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  fetchCalls = []
  vi.stubGlobal('fetch', (async (input: unknown) => {
    fetchCalls.push(String(input instanceof Request ? input.url : input))
    return new Response(JSON.stringify({ code: 0, choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  }) as typeof fetch)
})

afterEach(async () => {
  vi.unstubAllGlobals()
  delete process.env['WB_TEST_KILO_RETRY_MS']
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  // Windows 下台账异步落盘可能在 rm 过程中重建目录：重试删除直至成功
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(home, { recursive: true, force: true })
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
      if (attempt === 4 || (code !== 'ENOTEMPTY' && code !== 'EBUSY')) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
})

describe('upstream concurrency slot vs client abort', () => {
  it('does not call upstream when the client already disconnected', async () => {
    const { upstreamCall } = await importGateway()
    const controller = new AbortController()
    controller.abort()
    await expect(upstreamCall(account, { model: 'hy3' }, controller.signal)).rejects.toThrow()
    expect(fetchCalls).toHaveLength(0)
  })

  it('still calls upstream for a connected client', async () => {
    const { upstreamCall } = await importGateway()
    const controller = new AbortController()
    const response = await upstreamCall(account, { model: 'hy3' }, controller.signal)
    expect(response.status).toBe(200)
    expect(fetchCalls).toHaveLength(1)
  })
})

describe('gateway.json corruption guard', () => {
  it('never resets the config when the file exists but is unreadable', async () => {
    const { gatewayConfig } = await importGateway()
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    const file = path.join(store, 'gateway.json')
    await writeFile(file, '{broken')
    await expect(gatewayConfig()).rejects.toThrow(/无法读取/)
    expect(await readFile(file, 'utf8')).toBe('{broken')
    // 修复文件后恢复正常读取，且 Key 来自文件而不是重新生成
    await writeFile(file, JSON.stringify({ virtualKey: 'wb-keep-me', models: ['hy3'] }))
    const config = await gatewayConfig()
    expect(config.virtualKey).toBe('wb-keep-me')
    expect(await readFile(file, 'utf8')).toContain('wb-keep-me')
  })
})

describe('chat completions streaming fallback', () => {
  async function streamChat(upstreamSse: string): Promise<string> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([account]))
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key',
      models: ['glm-5.3-flash'],
      thinking: 'default',
      activeAccountId: account.id,
    }))
    vi.stubGlobal('fetch', (async () => new Response(upstreamSse, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch)

    const { handleGateway } = await importGateway()
    const server = createServer((req, res) => {
      void handleGateway(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request({
          host: '127.0.0.1',
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          agent: false,
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer test-key',
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', reject)
        req.end(JSON.stringify({ model: 'glm-5.3-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
      })
      expect(result.status).toBe(200)
      await vi.waitFor(async () => {
        await readFile(path.join(store, 'gateway-usage.json'), 'utf8')
      })
      return result.body
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  }

  function parseEvents(body: string): { deltas: Record<string, unknown>[]; finishReasons: string[]; usage: Record<string, unknown>[] } {
    const events = body
      .split('\n')
      .filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
      .map((line) => JSON.parse(line.slice(6)) as { choices?: { delta?: Record<string, unknown>; finish_reason?: string }[]; usage?: Record<string, unknown> })
    return {
      deltas: events.flatMap((event) => event.choices?.[0]?.delta ? [event.choices[0].delta] : []),
      finishReasons: events.flatMap((event) => event.choices?.[0]?.finish_reason ? [event.choices[0].finish_reason] : []),
      usage: events.flatMap((event) => event.usage ? [event.usage] : []),
    }
  }

  it('does not inject a thinking banner when the turn only contains a tool call', async () => {
    const body = await streamChat([
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"思考","function_call":null,"refusal":"","tool_calls":[],"extra_fields":null}}]}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"","function_call":null,"refusal":"","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"Skill","arguments":"{\\"name\\":"}}],"extra_fields":null}}]}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"","function_call":null,"refusal":"","tool_calls":[{"index":0,"function":{"arguments":"\\"wb-desktop-driver\\"}"}}],"extra_fields":null}}]}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"","function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}',
      'data: [DONE]',
      '',
    ].join('\n\n'))
    const { deltas, finishReasons, usage } = parseEvents(body)
    expect(deltas.flatMap((delta) => delta['content'] ? [String(delta['content'])] : [])).toEqual([])
    expect(deltas.map((delta) => delta['reasoning_content']).filter(Boolean).join('')).toBe('思考')
    expect(deltas.flatMap((delta) => Array.isArray(delta['tool_calls']) ? delta['tool_calls'] : [])).toEqual([
      { index: 0, id: 'call_1', type: 'function', function: { name: 'Skill', arguments: '{"name":' } },
      { index: 0, function: { arguments: '"wb-desktop-driver"}' } },
    ])
    expect(finishReasons).toContain('tool_calls')
    expect(usage).toEqual([{ prompt_tokens: 1, completion_tokens: 2 }])
  })

  it('still injects a thinking banner for a reasoning-only response', async () => {
    const body = await streamChat([
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"只想不说","function_call":null,"refusal":"","tool_calls":[],"extra_fields":null}}]}',
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning_content":"","function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}',
      'data: [DONE]',
      '',
    ].join('\n\n'))
    const { deltas } = parseEvents(body)
    expect(deltas.flatMap((delta) => delta['content'] ? [String(delta['content'])] : [])).toEqual([
      '〔模型思考过程，未产出最终回答〕只想不说',
    ])
  })
})

describe('kilo 429 backoff retry（真实计时器 + 延迟注入，避免 CI 上 fake-timers 与回环 IO 互饿）', () => {
  const SSE_OK = 'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n'

  /** 起一个只挂 handleGateway 的回环服务 + kilo 模型目录；退避延迟经 env 注入为 5ms/10ms */
  async function startKiloGateway(fetchImpl: () => Promise<Response>) {
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([account]))
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key',
      models: ['kilo/z-ai/glm-5.3:free'],
      thinking: 'default',
      activeAccountId: account.id,
    }))
    process.env['WB_TEST_KILO_RETRY_MS'] = '5,10'
    vi.stubGlobal('fetch', (async () => fetchImpl()) as typeof fetch)
    const { handleGateway } = await importGateway()
    const server = createServer((req, res) => {
      void handleGateway(req, res, new URL(req.url ?? '/', 'http://127.0.0.1')).catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: String(error) }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const chat = (): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ model: 'kilo/z-ai/glm-5.3:free', stream: true, messages: [{ role: 'user', content: 'hi' }] }))
    })
    return {
      chat,
      async close() {
        delete process.env['WB_TEST_KILO_RETRY_MS']
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      },
    }
  }

  it('429 退避重试后成功（两次限流 → 第三次 200，共 3 次上游调用）', async () => {
    let upstreamCalls = 0
    const gw = await startKiloGateway(async () => {
      upstreamCalls++
      if (upstreamCalls <= 2) return new Response('{"error":{"code":"rate_limited","message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } })
      return new Response(SSE_OK, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const result = await gw.chat()
      expect(result.status).toBe(200)
      expect(upstreamCalls).toBe(3)
      expect(result.body).toContain('"content":"hi"')
      // 等台账落盘完成，避免 afterEach 清理目录时撞上异步写入
      const usageFile = path.join(home, '.wb-hub', 'gateway-usage.json')
      await vi.waitFor(async () => {
        await readFile(usageFile, 'utf8')
      })
    } finally {
      await gw.close()
    }
  })

  it('429 重试耗尽后如实透传 rate_limit_error，台账记 kilo_rate_limited', async () => {
    let upstreamCalls = 0
    const gw = await startKiloGateway(async () => {
      upstreamCalls++
      return new Response('{"error":{"code":"rate_limited","message":"slow down"}}', { status: 429, headers: { 'content-type': 'application/json' } })
    })
    const store = path.join(home, '.wb-hub')
    try {
      const result = await gw.chat()
      expect(result.status).toBe(429)
      expect(upstreamCalls).toBe(3)
      const parsed = JSON.parse(result.body) as { error: { type: string; message: string } }
      expect(parsed.error.type).toBe('rate_limit_error')
      expect(parsed.error.message).toContain('slow down')
      await vi.waitFor(async () => {
        const usage = await readFile(path.join(store, 'gateway-usage.json'), 'utf8')
        expect(usage).toContain('kilo_rate_limited')
        expect(usage).toContain('Kilo 池限流中')
      }, { timeout: 5000, interval: 100 })
    } finally {
      await gw.close()
    }
  })
})

describe('kilo catalog daily auto-sync', () => {
  async function writeGatewayConfig(modelCatalog: Array<Record<string, unknown>>): Promise<void> {
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    // 存储形状必须带 models（旧版 id 列表字段）——gatewayConfig 以它判定「已有配置」
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key',
      models: modelCatalog.map((m) => m.id),
      modelCatalog,
    }))
  }

  it('清单无 kilo 条目 → 跳过且不打上游（移除全部 kilo 即关闭车道，自动同步不复活）', async () => {
    await writeGatewayConfig([{ id: 'glm-5.3-flash', source: 'builtin', provider: 'wb' }])
    let fetchCalls = 0
    vi.stubGlobal('fetch', (async () => { fetchCalls++; return new Response('{"data":[]}', { status: 200 }) }) as typeof fetch)
    const { autoSyncKiloCatalog } = await importGateway()
    const result = await autoSyncKiloCatalog()
    expect(result).toEqual({ skipped: true })
    expect(fetchCalls).toBe(0)
  })

  it('有 kilo 条目 → 正常同步：kilos 整体替换、wb 条目不动', async () => {
    await writeGatewayConfig([
      { id: 'glm-5.3-flash', source: 'builtin', provider: 'wb' },
      { id: 'kilo/old-model:free', name: 'old', contextWindow: 1000, images: false, toolCall: false, tags: ['免费'], source: 'remote', provider: 'kilo' },
    ])
    vi.stubGlobal('fetch', (async () => new Response(JSON.stringify({ data: [{ id: 'z-ai/glm-5.3:free', name: 'GLM', isFree: true }] }), { status: 200 })) as typeof fetch)
    const { autoSyncKiloCatalog, gatewayConfig } = await importGateway()
    const result = await autoSyncKiloCatalog()
    expect('count' in result && result.count).toBe(1)
    const ids = (await gatewayConfig()).modelCatalog?.map((m) => m.id) ?? []
    expect(ids).toContain('glm-5.3-flash')
    expect(ids).toContain('kilo/z-ai/glm-5.3:free')
    expect(ids).not.toContain('kilo/old-model:free')
  })
})

describe('401 自动刷新的 token 写回与重试（回归缺陷 1/2）', () => {
  /** 写 accounts.json + gateway.json */
  async function seed(): Promise<string> {
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn' },
    ]))
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key', models: ['glm-5.3-flash'], thinking: 'default', activeAccountId: 'a1',
    }))
    return store
  }

  /** stub 上游：旧 token → 401；新 token → 200；refresh → 轮换出新 token */
  function stubUpstream(chatAuthHeaders: string[], counter: { refresh: number }): void {
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/auth/token/refresh')) {
        counter.refresh++
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600 } }), { status: 200 })
      }
      if (url.includes('/v2/accounts')) {
        return new Response(JSON.stringify({ code: 0, data: { data: { accounts: [] } } }), { status: 200 })
      }
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      chatAuthHeaders.push(auth)
      return auth.includes('old-at')
        ? new Response('unauthorized', { status: 401 })
        : new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch)
  }

  it('缺陷2：401 刷新成功后重试必须使用新 access_token（不能继续发旧 token）', async () => {
    const store = await seed()
    const { upstreamCall } = await importGateway()
    // 与网关共用同一 store 模块实例，先加载账本（真实运行时 activeGatewayAccount 已做过）
    const storeMod = await import('./store.ts')
    await storeMod.loadAccounts()
    const chatAuthHeaders: string[] = []
    const counter = { refresh: 0 }
    stubUpstream(chatAuthHeaders, counter)

    const response = await upstreamCall(
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn' },
      { model: 'glm-5.3-flash' },
    )
    expect(counter.refresh).toBe(1)
    expect(chatAuthHeaders).toHaveLength(2)
    // 关键：重试必须带新 token（旧实现仍发 old-at → 再次 401）
    expect(chatAuthHeaders[1]).toContain('new-at')
    expect(response.status).toBe(200)
    const persisted = JSON.parse(await readFile(path.join(store, 'accounts.json'), 'utf8')) as { access_token: string; refresh_token: string }[]
    expect(persisted[0]!.access_token).toBe('new-at')
    expect(persisted[0]!.refresh_token).toBe('new-rt')
  })

  it('缺陷1：飞行中请求的账号引用在 loadAccounts 重载后失效，刷新结果仍须按 id 写回', async () => {
    const store = await seed()
    const { upstreamCall } = await importGateway()
    const storeMod = await import('./store.ts')
    const staleRef = (await storeMod.loadAccounts())[0]!
    // 外部进程写盘（mtime 变化）→ loadAccounts 重建数组与对象 → staleRef 成为孤儿引用
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn' },
    ]))
    await storeMod.loadAccounts()
    expect(storeMod.currentAccounts().indexOf(staleRef)).toBe(-1) // 确认引用已失效

    const chatAuthHeaders: string[] = []
    const counter = { refresh: 0 }
    stubUpstream(chatAuthHeaders, counter)

    const response = await upstreamCall(staleRef, { model: 'glm-5.3-flash' })
    expect(counter.refresh).toBe(1)
    // 旧实现：indexOf 返回 -1 → 新 token 静默丢弃 → 服务端已轮换 → 磁盘 refresh_token 作废
    expect(response.status).toBe(200)
    const persisted = JSON.parse(await readFile(path.join(store, 'accounts.json'), 'utf8')) as { access_token: string; refresh_token: string }[]
    expect(persisted[0]!.access_token).toBe('new-at')
    expect(persisted[0]!.refresh_token).toBe('new-rt')
  })
})

describe('网关 401 刷新链路可观测性（回归缺陷 3）', () => {
  it('401 自动刷新与重试结果写入日志环（不再是无日志黑盒）', async () => {
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn' },
    ]))
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key', models: ['glm-5.3-flash'], thinking: 'default', activeAccountId: 'a1',
    }))
    const { upstreamCall } = await importGateway()
    const storeMod = await import('./store.ts')
    await storeMod.loadAccounts()
    const logMod = await import('./core/log.ts')
    const before = logMod.recentLogs().length
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/auth/token/refresh')) {
        return new Response(JSON.stringify({ code: 0, data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600 } }), { status: 200 })
      }
      if (url.includes('/v2/accounts')) return new Response(JSON.stringify({ code: 0, data: { data: { accounts: [] } } }), { status: 200 })
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      return auth.includes('old-at')
        ? new Response('unauthorized', { status: 401 })
        : new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch)
    await upstreamCall(
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn' },
      { model: 'glm-5.3-flash' },
    )
    const newLogs = logMod.recentLogs().slice(0, logMod.recentLogs().length - before)
    const messages = newLogs.map((l) => l.message)
    expect(messages.some((m) => m.includes('网关 401') && m.includes('触发自动刷新'))).toBe(true)
    expect(messages.some((m) => m.includes('网关 401 刷新后重试'))).toBe(true)
  })
})

describe('trace 集成：401 现场必须留痕（P0 可观测性）', () => {
  it('401 时记录上游响应体/响应头键名/请求头键名/token 新鲜度/关联 ID，且不含凭据', async () => {
    const store = path.join(home, '.wb-hub')
    await mkdir(store, { recursive: true })
    await writeFile(path.join(store, 'accounts.json'), JSON.stringify([
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn', refreshedAt: Date.now() - 7200_000 },
    ]))
    await writeFile(path.join(store, 'gateway.json'), JSON.stringify({
      virtualKey: 'test-key', models: ['glm-5.3-flash'], thinking: 'default', activeAccountId: 'a1',
    }))
    const { upstreamCall } = await importGateway()
    const storeMod = await import('./store.ts')
    await storeMod.loadAccounts()
    const traceMod = await import('./core/trace.ts')
    traceMod.clearTraces()
    traceMod.setTraceFile('')

    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/auth/token/refresh')) {
        // 刷新也失败（revoked）——复现真实场景
        return new Response(JSON.stringify({ code: 12153, message: 'refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }), { status: 200 })
      }
      if (url.includes('/v2/accounts')) return new Response(JSON.stringify({ code: 0, data: { data: { accounts: [] } } }), { status: 200 })
      return new Response('<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>', { status: 401 })
    }) as typeof fetch)

    await upstreamCall(
      { id: 'a1', email: 'a1@x.com', uid: 'u1', access_token: 'old-at', refresh_token: 'old-rt', variant: 'cn', domain: 'workbuddy.cn', refreshedAt: Date.now() - 7200_000 },
      { model: 'glm-5.3-flash' },
    )

    const traces = traceMod.recentTraces()
    const rejected = traces.find((t) => t.category === 'gateway-401' && t.event === 'upstream-rejected')
    expect(rejected).toBeDefined()
    // P0 关键字段
    expect(rejected!.status).toBe(401)
    expect(rejected!.upstreamBody).toContain('401 Authorization Required')
    expect(rejected!.upstreamHeaderNames).toContain('content-type')
    expect(rejected!.requestHeaderNames).toContain('authorization') // 只有键名
    expect(rejected!.requestHeaderNames).toContain('x-ide-type')
    expect(rejected!.correlationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(rejected!.tokenAgeSec).toBeGreaterThan(7000) // 约 2 小时前刷新
    expect(rejected!.trigger).toBe('gateway-401')
    expect(typeof rejected!.durationMs).toBe('number')

    // refresh 失败现场
    const refreshFailed = traces.find((t) => t.category === 'refresh' && t.event === 'failed')
    expect(refreshFailed).toBeDefined()
    expect(refreshFailed!.upstreamBody).toContain('invalid_grant')
    expect(refreshFailed!.trigger).toBe('gateway-401')

    // 隐私红线：trace 里绝不能出现凭据
    const all = JSON.stringify(traces)
    expect(all).not.toContain('old-at')
    expect(all).not.toContain('old-rt')
    expect(all).not.toContain('test-key')
  })
})
