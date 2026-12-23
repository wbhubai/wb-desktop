import { describe, expect, it } from 'vitest'
import type { KeepaliveRow } from './refresh.ts'
import { refreshHeaders, refreshUrl, isTokenStale, runKeepaliveCycle, type KeepaliveRow } from './refresh.ts'
import type { WbAccount } from './account.ts'

describe('refresh url', () => {
  it('follows the account variant', () => {
    expect(refreshUrl('cn')).toBe('https://www.codebuddy.cn/v2/plugin/auth/token/refresh')
    expect(refreshUrl('ai')).toBe('https://www.workbuddy.ai/v2/plugin/auth/token/refresh')
  })
})

describe('refresh headers (AC11)', () => {
  it('always declare the plugin refresh source, with no platform header', () => {
    for (const account of [{ access_token: 'at', refresh_token: 'rt-value' }, { access_token: 'at', refresh_token: 'rt-value', variant: 'cn' }, { access_token: 'at', refresh_token: 'rt-value', variant: 'ai' }] as WbAccount[]) {
      const headers = refreshHeaders(account, 'rt-value')
      expect(headers['X-Auth-Refresh-Source']).toBe('plugin')
      expect(headers['X-Refresh-Token']).toBe('rt-value')
      expect(headers['platform']).toBeUndefined()
      expect(headers['Authorization']).toBe('Bearer at')
    }
  })
})

describe('stale detection', () => {
  const NOW = 1_700_000_000_000
  it('missing expiry is stale; within window is fresh', () => {
    expect(isTokenStale({}, 24, NOW)).toBe(true)
    expect(isTokenStale({ expiresAt: NOW + 48 * 3_600_000 }, 24, NOW)).toBe(false)
    expect(isTokenStale({ expiresAt: NOW + 12 * 3_600_000 }, 24, NOW)).toBe(true)
    expect(isTokenStale({ expiresAt: NOW - 1 }, 24, NOW)).toBe(true)
  })
})

describe('keepalive cycle', () => {
  const NOW = 1_700_000_000_000
  it('missing refresh token marks needs_relogin', async () => {
    const updates: WbAccount[] = []
    const result = await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'at', expiresAt: NOW + 3_600_000 }],
      { keepaliveDays: 0 },
      (updated) => updates.push(updated),
      { now: () => NOW },
    )
    expect(result.checked).toBe(1)
    expect(result.refreshed[0] as KeepaliveRow).toMatchObject({ email: 'a@x.com', status: 'missing_rt' })
    expect(updates[0]!['needs_relogin']).toBe(true)
  })
  it('unconditional refresh when keepaliveDays is 0', async () => {
    const http = async (_url: string, _method: 'GET' | 'POST', _body?: unknown, headers?: Record<string, string>) => {
      expect(headers?.['X-Auth-Refresh-Source']).toBe('plugin')
      return { code: 0, data: { accessToken: 'at2', expiresIn: 3600 } }
    }
    const updates: WbAccount[] = []
    const result = await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt', expiresAt: NOW + 400 * 3_600_000 }],
      { keepaliveDays: 0 },
      (updated) => updates.push(updated),
      { now: () => NOW, http },
    )
    expect(result.refreshed[0]?.status).toBe('ok')
    expect(updates[0]!['access_token']).toBe('at2')
    expect(updates[0]!['needs_relogin']).toBeUndefined()
    expect(updates[0]!['refreshedAt']).toBe(NOW)
  })
  it('skips accounts within the keepalive window', async () => {
    let calls = 0
    const http = async () => {
      calls++
      return { code: 0, data: { accessToken: 'x' } }
    }
    const result = await runKeepaliveCycle(
      [{ id: 'a', access_token: 'at', refresh_token: 'rt', expiresAt: NOW + 40 * 86_400_000 }],
      { keepaliveDays: 30 },
      () => {},
      { now: () => NOW, http },
    )
    expect(calls).toBe(0)
    expect(result.refreshed).toHaveLength(0)
  })
  it('single failure counts but does not mark needs_relogin; 3 consecutive does', async () => {
    const http = async () => ({ code: 403, message: 'forbidden' })
    const updates: WbAccount[] = []
    const account = { id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }
    const result = await runKeepaliveCycle(
      [{ ...account }],
      { keepaliveDays: 0 },
      (updated) => updates.push({ ...updated }),
      { now: () => NOW, http },
    )
    expect(result.refreshed[0]?.status).toBe('failed')
    expect(updates[0]!['needs_relogin']).toBeUndefined()
    expect(updates[0]!['refresh_fail_count']).toBe(1)

    // 连续第 2、3 次失败（以更新后的账号为基底，计数累加）
    let current = updates[updates.length - 1]!
    for (let i = 2; i <= 3; i++) {
      updates.length = 0
      await runKeepaliveCycle([current], { keepaliveDays: 0 }, (updated) => updates.push({ ...updated }), { now: () => NOW, http })
      current = updates[updates.length - 1]!
    }
    expect(current['refresh_fail_count']).toBe(3)
    expect(current['needs_relogin']).toBe(true)
    expect(current['needs_relogin_reason']).toContain('403')
  })

  it('success clears the consecutive-fail counter', async () => {
    const updates: WbAccount[] = []
    const flaky = { count: 0 }
    const http = async () => {
      flaky.count += 1
      return flaky.count <= 2 ? { code: 500, message: 'blip' } : { code: 0, data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresAt: NOW + 3_600_000 } }
    }
    let current: WbAccount = { id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }
    for (let i = 0; i < 3; i++) {
      let batch: WbAccount[] = []
      await runKeepaliveCycle([current], { keepaliveDays: 0 }, (updated) => batch.push({ ...updated }), { now: () => NOW, http })
      current = batch[batch.length - 1]!
    }
    expect(current['refresh_fail_count']).toBeUndefined()
    expect(current['needs_relogin']).toBeUndefined()
    expect(current['access_token']).toBe('new-at')
  })
})

describe('transient refresh failures (频控不计连败、不标重登)', () => {
  const NOW = 1_700_000_000_000
  it('12153 频控失败不计连败、不标重登，写入退避时刻并标记 transient', async () => {
    const updates: WbAccount[] = []
    const http = async () => ({ code: 12153, message: '刷新太频繁，请稍后再试' })
    const result = await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }],
      { keepaliveDays: 0 },
      (updated) => updates.push({ ...updated }),
      { now: () => NOW, http },
    )
    const row = result.refreshed[0] as KeepaliveRow
    expect(row.status).toBe('failed')
    expect(row.transient).toBe(true)
    expect(row.accountId).toBe('a')
    const updated = updates[updates.length - 1]!
    expect(updated['needs_relogin']).toBeUndefined()
    expect(updated['refresh_fail_count']).toBeUndefined()
    expect(updated['refresh_retry_at']).toBe(NOW + 5 * 60_000)
  })

  it('连续多次频控也绝不走向重登计数', async () => {
    const http = async () => ({ code: 12153, message: '刷新太频繁' })
    let current: WbAccount = { id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }
    for (let i = 0; i < 5; i++) {
      const batch: WbAccount[] = []
      await runKeepaliveCycle([current], { keepaliveDays: 0 }, (u) => batch.push({ ...u }), { now: () => NOW + i * 60_000, http })
      current = batch[batch.length - 1]!
    }
    expect(current['needs_relogin']).toBeUndefined()
    expect(current['refresh_fail_count']).toBeUndefined()
  })

  it('文案带频繁语义（非已知码）同样按瞬时分类', async () => {
    const updates: WbAccount[] = []
    const http = async () => ({ code: 500, message: '操作过于频繁，请稍后再试' })
    const result = await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }],
      { keepaliveDays: 0 },
      (updated) => updates.push({ ...updated }),
      { now: () => NOW, http },
    )
    expect((result.refreshed[0] as KeepaliveRow).transient).toBe(true)
    expect(updates[updates.length - 1]!['refresh_fail_count']).toBeUndefined()
  })

  it('12153 码包裹的 revoked/invalid_grant 是永久失效——不按瞬时分流（2026-12-21 会话吊销实案）', async () => {
    const http = async () => ({
      code: 12153,
      message: 'refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)',
    })
    let current: WbAccount = { id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }
    for (let i = 0; i < 3; i++) {
      const batch: WbAccount[] = []
      await runKeepaliveCycle([current], { keepaliveDays: 0 }, (u) => batch.push({ ...u }), { now: () => NOW + i * 60_000, http })
      current = batch[batch.length - 1]!
    }
    // 被吊销的 refresh_token 重试一万次也不会活：必须计入连败走向「需重新登录」
    expect(current['needs_relogin']).toBe(true)
    expect(current['refresh_retry_at']).toBeUndefined()
  })

  it('真失效（refresh token 无效类）仍计入连败走向重登', async () => {
    const http = async () => ({ code: 12125, message: 'refresh token 无效' })
    let current: WbAccount = { id: 'a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt' }
    for (let i = 0; i < 3; i++) {
      const batch: WbAccount[] = []
      await runKeepaliveCycle([current], { keepaliveDays: 0 }, (u) => batch.push({ ...u }), { now: () => NOW + i * 60_000, http })
      current = batch[batch.length - 1]!
    }
    expect(current['needs_relogin']).toBe(true)
    expect(current['needs_relogin_reason']).toContain('12125')
  })
})

describe('刷新后用新 token 激活会话（复刻官方 fetchAccounts）', () => {
  const NOW = 1_700_000_000_000
  it('刷新成功后用新 token 调 GET /v2/accounts 激活会话（复刻官方 fetchAccounts）', async () => {
    const requests: { url: string; method: string; hasBody: boolean; headers: Record<string, string> }[] = []
    const http = async (url: string, method: string, body: unknown, headers: Record<string, string> = {}) => {
      requests.push({ url, method, hasBody: body !== undefined, headers: { Authorization: headers['Authorization'] ?? '', 'X-Domain': headers['X-Domain'] ?? '' } })
      if (url.includes('/auth/token/refresh')) {
        return { code: 0, data: { accessToken: 'new-at', refreshToken: 'rt2', domain: 'workbuddy.cn' } }
      }
      if (url.includes('/v2/accounts')) {
        return { code: 0, data: { data: { accounts: [{ uid: 'u1', pluginEnabled: true }] } } }
      }
      return { code: 0 }
    }
    await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'old-at', refresh_token: 'rt', domain: 'workbuddy.cn' }],
      { keepaliveDays: 0 },
      () => {},
      { now: () => NOW, http },
    )
    const acctCall = requests.find((r) => r.url.includes('/v2/accounts'))
    expect(acctCall).toBeDefined()
    expect(acctCall!.url).toBe('https://www.codebuddy.cn/v2/accounts')
    expect(acctCall!.method).toBe('GET')
    expect(acctCall!.hasBody).toBe(false)
    expect(acctCall!.headers['Authorization']).toBe('Bearer new-at')
    expect(acctCall!.headers['X-Domain']).toBe('workbuddy.cn')
  })
})

describe('刷新响应新字段捕获（5.13.2 适配预研）', () => {
  it('sessionState 入账；未知新字段名经 observedNewKeys 上报（已知字段与 token 值不重复上报）', async () => {
    const updates: WbAccount[] = []
    const http = async () => ({
      code: 0,
      data: { accessToken: 'new-at', tokenType: 'Bearer', domain: 'workbuddy.cn', sessionState: 'ss-abc123', brandNewField: { x: 1 }, refreshExpiresIn: 1209600 },
    })
    const result = await runKeepaliveCycle(
      [{ id: 'a', email: 'a@x.com', access_token: 'old-at', refresh_token: 'rt' }],
      { keepaliveDays: 0 },
      (updated) => updates.push({ ...updated }),
      { now: () => 1_700_000_000_000, http },
    )
    const updated = updates[updates.length - 1]!
    expect(updated['sessionState']).toBe('ss-abc123')
    expect(updated['domain']).toBe('workbuddy.cn')
    expect(updated['token_type']).toBe('Bearer')
    expect(updated['access_token']).toBe('new-at')
    const row = result.refreshed[0] as KeepaliveRow & { observedNewKeys?: string[] }
    expect(row.observedNewKeys).toEqual(['brandNewField'])
  })
})
