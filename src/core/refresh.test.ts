import { describe, expect, it } from 'vitest'
import type { KeepaliveRow } from './refresh.ts'
import { nativeCadenceShouldRefresh, quarantineBackoffMs, refreshAccountToken, refreshHeaders, refreshUrl, isTokenStale, runKeepaliveCycle, type KeepaliveRow } from './refresh.ts'
import type { WbAccount } from './account.ts'

describe('refresh url', () => {
  it('follows the account variant', () => {
    expect(refreshUrl('cn')).toBe('https://www.workbuddy.cn/v2/plugin/auth/token/refresh')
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

describe('refresh single-flight（RT 一次性轮换防自伤）', () => {
  const NOW = 1_700_000_000_000
  const mkAccount = (id: string) => ({ id, email: `${id}@x.com`, access_token: 'at', refresh_token: 'rt' }) as WbAccount

  it('同一账号并发刷新只发一次 HTTP，双方复用同一结果', async () => {
    let calls = 0
    // 只计刷新 POST：刷新成功后的激活 GET /v2/accounts 复用同一 http 注入，不计入
    const http = async (_url: string, method: 'GET' | 'POST') => {
      if (method !== 'POST') return { code: 0, data: [] }
      calls += 1
      return { code: 0, data: { accessToken: 'at2', expiresIn: 3600 } }
    }
    const updates: WbAccount[] = []
    const [r1, r2] = await Promise.all([
      refreshAccountToken(mkAccount('a'), (u) => updates.push(u), { http, now: () => NOW }),
      refreshAccountToken(mkAccount('a'), (u) => updates.push(u), { http, now: () => NOW }),
    ])
    expect(calls).toBe(1)
    expect(r2).toBe(r1)
    expect(updates).toHaveLength(1)
  })

  it('不同账号互不合并；上一笔完成后新请求照常发起', async () => {
    let calls = 0
    const http = async (_url: string, method: 'GET' | 'POST') => {
      if (method !== 'POST') return { code: 0, data: [] }
      calls += 1
      return { code: 0, data: { accessToken: 'at2', expiresIn: 3600 } }
    }
    const noop = () => {}
    await Promise.all([
      refreshAccountToken(mkAccount('a'), noop, { http, now: () => NOW }),
      refreshAccountToken(mkAccount('b'), noop, { http, now: () => NOW }),
    ])
    expect(calls).toBe(2)
    await refreshAccountToken(mkAccount('a'), noop, { http, now: () => NOW })
    expect(calls).toBe(3)
  })
})

describe('族灭后认领官方副本（免重登自愈）', () => {
  const NOW = 1_700_000_000_000
  const mkAccount = (over: Partial<WbAccount> = {}) =>
    ({ id: 'a', uid: 'u-a', email: 'a@x.com', access_token: 'at', refresh_token: 'rt', expiresAt: NOW + 100 * 3_600_000, ...over }) as WbAccount
  const revoked = { code: 12153, message: '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }

  /** 首次刷新 POST 返回族灭，其后成功；记录第二次 POST 携带的 X-Refresh-Token */
  function revocationHttp(seenRt: string[]) {
    let posts = 0
    return async (_url: string, method: 'GET' | 'POST', _body?: unknown, headers?: Record<string, string>) => {
      if (method !== 'POST') return { code: 0, data: [] }
      posts += 1
      if (posts === 1) return revoked
      seenRt.push(String(headers?.['X-Refresh-Token']))
      return { code: 0, data: { accessToken: 'at2', expiresIn: 3600 } }
    }
  }

  it('官方副本更新（expiresAt 更晚）：认领、换新 RT 重试并成功', async () => {
    const seenRt: string[] = []
    const updates: WbAccount[] = []
    const readOfficialCredentials = async () =>
      ({ id: 'x', uid: 'u-a', refresh_token: 'rt-official', access_token: 'at-off', expiresAt: NOW + 400 * 3_600_000 }) as WbAccount
    const result = await refreshAccountToken(mkAccount(), (u) => updates.push(u), { http: revocationHttp(seenRt), now: () => NOW, readOfficialCredentials })
    expect(result.ok).toBe(true)
    expect(seenRt).toEqual(['rt-official'])
    expect(updates.some((u) => u['refresh_token'] === 'rt-official')).toBe(true)
    expect(updates.every((u) => u['id'] === 'a')).toBe(true)
  })

  it('uid 不匹配（官方文件是别的账号）：绝不认领——防止把 A 的凭据写进 B 的条目', async () => {
    const seenRt: string[] = []
    const updates: WbAccount[] = []
    const readOfficialCredentials = async () =>
      ({ id: 'x', uid: 'u-other', refresh_token: 'rt-official', access_token: 'at-off', expiresAt: NOW + 400 * 3_600_000 }) as WbAccount
    const result = await refreshAccountToken(mkAccount(), (u) => updates.push(u), { http: revocationHttp(seenRt), now: () => NOW, readOfficialCredentials })
    expect(result.ok).toBe(false)
    expect(seenRt).toEqual([])
    expect(updates.every((u) => u['refresh_token'] === 'rt')).toBe(true)
  })

  it('官方副本更旧或相同：不认领（重用旧 RT 等于自杀），按正常失败计数', async () => {
    const seenRt: string[] = []
    const readOfficialCredentials = async () =>
      ({ id: 'x', uid: 'u-a', refresh_token: 'rt-old', access_token: 'at-old', expiresAt: NOW + 50 * 3_600_000 }) as WbAccount
    const result = await refreshAccountToken(mkAccount(), () => {}, { http: revocationHttp(seenRt), now: () => NOW, readOfficialCredentials })
    expect(result.ok).toBe(false)
    expect(seenRt).toEqual([])
    expect(result.error).toContain('invalid_grant')
  })

  it('退避曲线：30 分钟起步、指数翻倍、6 小时封顶', () => {
    expect(quarantineBackoffMs(1)).toBe(30 * 60_000)
    expect(quarantineBackoffMs(2)).toBe(60 * 60_000)
    expect(quarantineBackoffMs(3)).toBe(120 * 60_000)
    expect(quarantineBackoffMs(9)).toBe(6 * 3_600_000)
    expect(quarantineBackoffMs(99)).toBe(6 * 3_600_000)
  })

  it('族灭失败：返回 quarantined + 退避延迟，并把 refresh_retry_at 写回账号', async () => {
    const NOW = 1_700_000_000_000
    const updates: WbAccount[] = []
    const http = async (_url: string, method: 'GET' | 'POST') => {
      if (method !== 'POST') return { code: 0, data: [] }
      return { code: 12153, message: '12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)' }
    }
    const result = await refreshAccountToken(mkAccount('a'), (u) => updates.push(u), { http, now: () => NOW })
    expect(result.ok).toBe(false)
    expect(result.quarantined).toBe(true)
    expect(result.retryDelayMs).toBe(30 * 60_000)
    expect(updates[0]!['refresh_retry_at']).toBe(NOW + 30 * 60_000)
  })

  it('非族灭失败（普通错误码）：不返回 quarantined、不登记退避', async () => {
    const NOW = 1_700_000_000_000
    const updates: WbAccount[] = []
    const http = async (_url: string, method: 'GET' | 'POST') => {
      if (method !== 'POST') return { code: 0, data: [] }
      return { code: 500, message: 'internal error' }
    }
    const result = await refreshAccountToken(mkAccount('a'), (u) => updates.push(u), { http, now: () => NOW })
    expect(result.ok).toBe(false)
    expect(result.quarantined).toBeUndefined()
    expect(updates[0]!['refresh_retry_at']).toBeUndefined()
  })

  it('未注入读取器（关闭自愈路径）：行为与之前完全一致', async () => {
    const seenRt: string[] = []
    const result = await refreshAccountToken(mkAccount(), () => {}, { http: revocationHttp(seenRt), now: () => NOW })
    expect(result.ok).toBe(false)
    expect(seenRt).toEqual([])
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

  it('12153 码包裹的 revoked/invalid_grant 不按瞬时分流——计入连败走向重登，并按指数退避登记隔离探测（12-21 吊销实案 + 12-25 隔离自愈策略）', async () => {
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
    // 被吊销的 refresh_token 计入连败走向「需重新登录」；同时登记隔离退避探测——
    // 服务端会周期性解除隔离（12-24/25 实测 2h~40h 不等），解封后该次探测即自愈
    expect(current['needs_relogin']).toBe(true)
    expect(current['refresh_retry_at']).toBe(NOW + 2 * 60_000 + 120 * 60_000)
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
    expect(acctCall!.url).toBe('https://www.workbuddy.cn/v2/accounts')
    expect(acctCall!.method).toBe('GET')
    expect(acctCall!.hasBody).toBe(false)
    expect(acctCall!.headers['Authorization']).toBe('Bearer new-at')
    expect(acctCall!.headers['X-Domain']).toBe('www.workbuddy.cn')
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
    expect(updated['domain']).toBe('www.workbuddy.cn')
    expect(updated['token_type']).toBe('Bearer')
    expect(updated['access_token']).toBe('new-at')
    const row = result.refreshed[0] as KeepaliveRow & { observedNewKeys?: string[] }
    expect(row.observedNewKeys).toEqual(['brandNewField'])
  })
})


describe('nativeCadenceShouldRefresh（方案 C 调度判定）', () => {
  const NOW = 1_700_000_000_000
  it('健康账号刷新；隔离退避期、needs_relogin、无 RT 跳过', () => {
    expect(nativeCadenceShouldRefresh({ refresh_token: 'rt' }, NOW)).toBe(true)
    expect(nativeCadenceShouldRefresh({ refresh_token: 'rt', refresh_retry_at: NOW + 1000 }, NOW)).toBe(false)
    expect(nativeCadenceShouldRefresh({ refresh_token: 'rt', refresh_retry_at: NOW - 1000 }, NOW)).toBe(true)
    expect(nativeCadenceShouldRefresh({ refresh_token: 'rt', needs_relogin: true }, NOW)).toBe(false)
    expect(nativeCadenceShouldRefresh({}, NOW)).toBe(false)
  })
  it('官方 auth 当前持有的 uid 跳过原生续期（避免与官方 25m/活跃/401 刷新双写轮换 RT）', () => {
    const owned = new Set(['u-official'])
    expect(nativeCadenceShouldRefresh({ uid: 'u-official', refresh_token: 'rt' }, NOW, owned)).toBe(false)
    expect(nativeCadenceShouldRefresh({ uid: 'u-other', refresh_token: 'rt' }, NOW, owned)).toBe(true)
    expect(nativeCadenceShouldRefresh({ uid: 'u-official', refresh_token: 'rt' }, NOW)).toBe(true)
  })
})
