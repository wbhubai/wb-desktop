/**
 * refreshOne 日志（P0#2）：刷新失败必须进 /api/logs 日志环——2026-12-21/22 会话
 * 被踢事件排查时日志环 0 条刷新记录，直接拖慢定位。真实代码路径只替换全局 fetch。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const savedEnv = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
let home: string

beforeEach(async () => {
  const testRoot = path.join(process.env['LOCALAPPDATA'] ?? os.tmpdir(), 'wb-desktop-tests')
  await mkdir(testRoot, { recursive: true })
  home = await mkdtemp(path.join(testRoot, 'wb-reflog-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
})

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

describe('refreshOne 日志', () => {
  it('刷新失败（12153 包 revoked）写入日志环：含账号、原因与重试提示', async () => {
    vi.resetModules()
    const store = await import('./store.ts')
    await mkdir(store.DATA_DIR, { recursive: true })
    await writeFile(store.dataFile('accounts.json'), JSON.stringify([
      { id: 'acc-a', email: 'a@x.com', nickname: '演示甲', access_token: 'at', refresh_token: 'rt', variant: 'cn' },
    ]))
    vi.stubGlobal('fetch', (async () => new Response(JSON.stringify({
      code: 12153,
      message: 'refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)',
    }), { status: 200 })) as typeof fetch)
    const { refreshOne, recentLogs } = await import('./app.ts')
    const result = (await refreshOne('acc-a')) as { ok: boolean }
    expect(result.ok).toBe(false)
    const logs = recentLogs()
    const hit = logs.find((l) => String(l.message).includes('刷新失败') && String(l.message).includes('演示甲'))
    expect(hit).toBeDefined()
    expect(String(hit!.message)).toContain('revoked')
  })

  it('刷新成功且响应出现未知新字段时，写入观察日志（字段名不含值）', async () => {
    vi.resetModules()
    const store = await import('./store.ts')
    await mkdir(store.DATA_DIR, { recursive: true })
    await writeFile(store.dataFile('accounts.json'), JSON.stringify([
      { id: 'acc-b', email: 'b@x.com', nickname: '演示乙', access_token: 'at', refresh_token: 'rt', variant: 'cn' },
    ]))
    vi.stubGlobal('fetch', (async () => new Response(JSON.stringify({
      code: 0,
      data: { accessToken: 'new-at', sessionState: 'ss-x', brandNewField: { x: 1 } },
    }), { status: 200 })) as typeof fetch)
    const { refreshOne, recentLogs } = await import('./app.ts')
    await refreshOne('acc-b')
    const logs = recentLogs()
    const hit = logs.find((l) => String(l.message).includes('新字段') && String(l.message).includes('演示乙'))
    expect(hit).toBeDefined()
    expect(String(hit!.message)).toContain('brandNewField')
  })

  it('原生节奏续期跳过官方 auth 持有的 uid，只轮换未与官方共享的账号', async () => {
    vi.resetModules()
    const store = await import('./store.ts')
    await mkdir(store.DATA_DIR, { recursive: true })
    await writeFile(store.dataFile('accounts.json'), JSON.stringify([
      { id: 'acc-owned', uid: 'u-official', nickname: '官方占用', access_token: 'at1', refresh_token: 'rt-owned', variant: 'cn' },
      { id: 'acc-free', uid: 'u-free', nickname: '独立账号', access_token: 'at2', refresh_token: 'rt-free', variant: 'cn' },
    ]))
    const refreshedRts: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/v2/accounts')) return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 })
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
      const rt = String(headers['x-refresh-token'] ?? '')
      refreshedRts.push(rt)
      return new Response(JSON.stringify({ code: 0, data: { accessToken: `at-${rt}`, refreshToken: `rt2-${rt}`, expiresIn: 3600 } }), { status: 200 })
    }) as typeof fetch)
    const { nativeCadenceRefresh } = await import('./app.ts')
    await nativeCadenceRefresh({ readOfficialRoot: async () => ({ account: { uid: 'u-official' } }) })
    expect(refreshedRts).toEqual(['rt-free'])
  })

  it('隔离到期兜底扫描跳过官方持有的账号（防止旧 RT 重用吊销官方会话族）', async () => {
    vi.resetModules()
    const store = await import('./store.ts')
    await mkdir(store.DATA_DIR, { recursive: true })
    await writeFile(store.dataFile('accounts.json'), JSON.stringify([
      { id: 'acc-q1', uid: 'u-official', nickname: '官方隔离账号', access_token: 'at1', refresh_token: 'rt-q1', variant: 'cn', needs_relogin: true, refresh_retry_at: Date.now() - 1000 },
      { id: 'acc-q2', uid: 'u-free', nickname: '独立隔离账号', access_token: 'at2', refresh_token: 'rt-q2', variant: 'cn', needs_relogin: true, refresh_retry_at: Date.now() - 1000 },
    ]))
    const refreshedRts: string[] = []
    vi.stubGlobal('fetch', (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/v2/accounts')) return new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 })
      const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))
      const rt = String(headers['x-refresh-token'] ?? '')
      refreshedRts.push(rt)
      return new Response(JSON.stringify({ code: 0, data: { accessToken: `at-${rt}`, refreshToken: `rt2-${rt}`, expiresIn: 3600 } }), { status: 200 })
    }) as typeof fetch)
    const { quarantineSweep } = await import('./app.ts')
    await quarantineSweep({ readOfficialRoot: async () => ({ account: { uid: 'u-official' } }) })
    expect(refreshedRts).toEqual(['rt-q2'])
  })
})
