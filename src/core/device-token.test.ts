import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeviceTokenService } from './device-token.ts'
import { refreshAccountToken } from './refresh.ts'

afterEach(() => {
  vi.useRealTimers()
})

function mockNative(opts: { token?: string; reject?: boolean; delayMs?: number }) {
  let calls = 0
  let configuredArgs: unknown[] | undefined
  const loadModule = () => ({
    isSupported: () => true,
    getLoadError: () => null,
    configure: (...args: unknown[]) => { configuredArgs = args },
    fetchDeviceToken: async () => {
      calls++
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs))
      if (opts.reject) throw new Error('native sdk error: bad status')
      return opts.token ?? 'v3:test-device-token'
    },
  })
  return { loadModule, stats: () => ({ calls, configuredArgs }) }
}

describe('DeviceTokenService（对齐官方 device-token.js 规则）', () => {
  it('按官方 channelId 配置并返回 X-Device-Token，缓存内不重复拉取', async () => {
    const m = mockNative({ token: 'v3:abc' })
    const svc = new DeviceTokenService({ isTest: false, sdkDir: '/fake/sdk', loadModule: m.loadModule })
    const h1 = await svc.headersFor('https://www.workbuddy.cn/v2/plugin/auth/token?state=x')
    const h2 = await svc.headersFor('https://www.workbuddy.cn/v2/chat/completions')
    expect(h1).toEqual({ 'X-Device-Token': 'v3:abc' })
    expect(h2).toEqual({ 'X-Device-Token': 'v3:abc' })
    expect(m.stats().calls).toBe(1)
    expect(m.stats().configuredArgs?.[0]).toBe(109144)
  })

  it('token-issue / token-refresh / checkin 超时回传 TIMEOUT，普通路径超时省略头', async () => {
    vi.useFakeTimers()
    const m = mockNative({ delayMs: 10_000 })
    const svc = new DeviceTokenService({ isTest: false, sdkDir: '/fake/sdk', loadModule: m.loadModule })
    await vi.advanceTimersByTimeAsync(0)
    const pIssue = svc.headersFor('https://www.workbuddy.cn/v2/plugin/auth/token?state=x')
    const pRefresh = svc.headersFor('https://www.workbuddy.cn/v2/plugin/auth/token/refresh')
    const pChat = svc.headersFor('https://www.workbuddy.cn/v2/chat/completions')
    await vi.advanceTimersByTimeAsync(3100)
    expect(await pIssue).toEqual({ 'X-Device-Token-Error': 'TIMEOUT' })
    expect(await pRefresh).toEqual({ 'X-Device-Token-Error': 'TIMEOUT' })
    expect(await pChat).toEqual({})
  })

  it('原生拉取失败时回传脱敏后的 X-Device-Token-Error', async () => {
    const m = mockNative({ reject: true })
    const svc = new DeviceTokenService({ isTest: false, sdkDir: '/fake/sdk', loadModule: m.loadModule })
    const h = await svc.headersFor('https://www.workbuddy.cn/v2/plugin/auth/token/refresh')
    expect(h['X-Device-Token-Error']).toBeTruthy()
    expect(String(h['X-Device-Token-Error']).length).toBeLessThanOrEqual(64)
    expect(h['X-Device-Token']).toBeUndefined()
  })

  it('测试模式默认关闭、不加载原生模块', async () => {
    const m = mockNative({})
    const svc = new DeviceTokenService({ sdkDir: '/fake/sdk', loadModule: m.loadModule })
    expect(await svc.headersFor('https://www.workbuddy.cn/v2/plugin/auth/token/refresh')).toEqual({})
    expect(m.stats().calls).toBe(0)
  })
})

describe('refreshAccountToken 注入设备风控头', () => {
  it('刷新请求同时携带 X-Refresh-Token 与设备头', async () => {
    let seenHeaders: Record<string, string> | undefined
    await refreshAccountToken({ id: 'a1', nickname: 'n', variant: 'cn', access_token: 'at', refresh_token: 'rt-old', domain: 'www.workbuddy.cn' }, async () => {}, {
      http: async (url, _method, _body, headers) => {
        if (url.includes('/auth/token/refresh')) seenHeaders = headers
        return { code: 0, data: { accessToken: 'at-new', refreshToken: 'rt-new', expiresIn: 3600, accounts: [{ uid: 'u1', lastLogin: true }] } }
      },
      deviceTokenHeaders: async () => ({ 'X-Device-Token': 'v3:from-device' }),
    })
    expect(seenHeaders?.['X-Refresh-Token']).toBe('rt-old')
    expect(seenHeaders?.['X-Device-Token']).toBe('v3:from-device')
  })
})
