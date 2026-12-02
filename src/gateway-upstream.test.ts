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
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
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
