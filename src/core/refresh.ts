/**
 * Port of wbs `modules/refresh.rs` — token refresh with the mandatory
 * `X-Refresh-Token` / `X-Auth-Refresh-Source: plugin` headers, needs_relogin
 * marking on failure (retry-stop), lazy refresh and the daily keepalive cycle.
 */
import { buildAuthHeaders, getStr, upsertAccountIn, variantOf, type WbAccount } from './account.ts'
import { isPlainObject, nowMs } from './util.ts'
import type { HttpEnvelope, HttpFetcher } from './util.ts'
import { fetchHttp } from './util.ts'
import { variantApiEndpoint, variantApiPrefix, type WbVariant } from './variant.ts'

export interface RefreshDeps {
  http?: HttpFetcher
  now?: () => number
}

export interface RefreshResult {
  account: WbAccount
  ok: boolean
  error?: string
  /** true = 频控/会话冲突类瞬时失败：不计连败、不标重登，由保活流程延迟自动重试 */
  transient?: boolean
  /** 刷新响应中出现的新字段名（5.13.2 适配观察，只含键名不含值） */
  observedNewKeys?: string[]
}

/** 刷新响应的已知字段：之外的键经 observedNewKeys 上报（5.13.2 适配观察）。 */
const KNOWN_REFRESH_FIELDS = new Set([
  'accessToken', 'access_token',
  'refreshToken', 'refresh_token',
  'expiresAt', 'expires_at', 'expiresIn', 'expires_in',
  'refreshExpiresAt', 'refresh_expires_at', 'refreshExpiresIn', 'refresh_expires_in',
  'sessionState', 'session_state', 'tokenType', 'token_type', 'domain',
])

/** 频控类刷新失败的退避延迟：期间不重试（保活流程按此调度一次自动重试）。 */
export const REFRESH_RETRY_DELAY_MS = 5 * 60_000

/** 服务端频控/会话冲突类拒绝码：瞬时失败，不应计入「连续失败」走向重登计数。 */
const TRANSIENT_REFRESH_CODES = new Set([12153])

/** 频控类失败判定：已知拒绝码，或错误文案带频繁/限流语义。 */
export function isTransientRefreshFailure(code: number | null, message: string): boolean {
  // 永久失效优先于 12153 桶：上游会把 revoked/invalid_grant 包在 12153 码里返回——
  // 若按瞬时分流会陷入「5 分钟重试已死 refresh_token」的循环，且永不提示重新登录
  // （2026-12-21 会话吊销实案）
  if (/invalid[ _-]?grant|revoked|refresh token (已失效|无效|被吊销)|token[ _-]?revoked/i.test(message)) return false
  if (code !== null && TRANSIENT_REFRESH_CODES.has(code)) return true
  return /频繁|稍后再试|稍后重试|频率|rate[ _-]?limit/i.test(message)
}

/** Pure and testable: auth headers + X-Refresh-Token + X-Auth-Refresh-Source. */
export function refreshHeaders(account: WbAccount, refreshToken: string): Record<string, string> {
  return {
    ...buildAuthHeaders(account),
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
  }
}

export function refreshUrl(variant: WbVariant): string {
  return `${variantApiEndpoint(variant)}${variantApiPrefix(variant)}/auth/token/refresh`
}

function normTsValue(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = Math.trunc(value)
    return Math.abs(ms) < 10_000_000_000 ? ms * 1000 : ms
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      const ms = Math.trunc(parsed)
      return Math.abs(ms) < 10_000_000_000 ? ms * 1000 : ms
    }
  }
  return null
}

function str(response: Record<string, unknown>, key: string): string {
  const value = response[key]
  return typeof value === 'string' ? value : ''
}

function codeOf(response: HttpEnvelope): number | null {
  const code = (response as Record<string, unknown>)['code']
  if (typeof code === 'number' && Number.isFinite(code)) return code
  if (typeof code === 'string' && code.trim() !== '' && Number.isFinite(Number(code))) return Number(code)
  return null
}

function dataOf(response: HttpEnvelope): Record<string, unknown> {
  const data = (response as Record<string, unknown>)['data']
  return isPlainObject(data) ? data : {}
}

/**
 * Refresh one account. Failure paths bump a consecutive-fail counter and only
 * mark needs_relogin/reason after REFRESH_FAIL_THRESHOLD consecutive failures
 * (single failures are often transient: network blips / refresh races — the
 * flag itself is the retry-stop); success clears the counter and flags and
 * bumps refreshedAt. A missing refresh token is definite and marks immediately.
 */

/** 连续刷新失败多少次才标记 needs_relogin（参考 workbuddy2api-panel 的 12153 防抖语义）。 */
export const REFRESH_FAIL_THRESHOLD = 3
export async function refreshAccountToken(
  account: WbAccount,
  upsert: (updated: WbAccount) => void,
  deps: RefreshDeps = {},
): Promise<RefreshResult> {
  const http = deps.http ?? fetchHttp
  const now = deps.now ?? nowMs
  const variant = variantOf(account)
  const updated: WbAccount = { ...account }
  const refreshToken = getStr(updated, 'refresh_token')
  if (!refreshToken) {
    updated['needs_relogin'] = true
    updated['needs_relogin_reason'] = '缺少 refresh token，无法刷新，需重新登录'
    // 必须等待写盘：upsert 是异步持久化，不 await 会让连续两次刷新的落盘顺序不确定
    await upsert(updated)
    return { account: updated, ok: false, error: updated['needs_relogin_reason'] as string }
  }
  const response = await http(refreshUrl(variant), 'POST', {}, refreshHeaders(updated, refreshToken))
  const code = codeOf(response)
  if (code !== 0 && code !== 200) {
    const message = str(response, 'message') || str(response, 'msg') || '未知错误'
    if (isTransientRefreshFailure(code, message)) {
      // 频控/会话冲突：token 未失效（手动刷新即可成功的那种），不计连败、不标重登；
      // 记下退避时刻，由保活流程延迟一次自动重试
      updated['refresh_retry_at'] = now() + REFRESH_RETRY_DELAY_MS
      await upsert(updated)
      return {
        account: updated,
        ok: false,
        transient: true,
        error: `刷新被限流(${code ?? '空'})：${message}，${REFRESH_RETRY_DELAY_MS / 60_000} 分钟后自动重试`,
      }
    }
    const fails = Number.isFinite(Number(updated['refresh_fail_count'])) ? Number(updated['refresh_fail_count']) + 1 : 1
    updated['refresh_fail_count'] = fails
    if (fails >= REFRESH_FAIL_THRESHOLD) {
      updated['needs_relogin'] = true
      updated['needs_relogin_reason'] = `连续 ${fails} 次刷新失败(code=${code ?? '空'}): ${message}`
    }
    await upsert(updated)
    const errorText = `刷新失败(code=${code ?? '空'}): ${message}`
    return { account: updated, ok: false, error: updated['needs_relogin'] ? (updated['needs_relogin_reason'] as string) : errorText }
  }
  const data = dataOf(response)
  const accessToken = str(data, 'accessToken') || str(data, 'access_token')
  if (!accessToken) {
    const fails = Number.isFinite(Number(updated['refresh_fail_count'])) ? Number(updated['refresh_fail_count']) + 1 : 1
    updated['refresh_fail_count'] = fails
    if (fails >= REFRESH_FAIL_THRESHOLD) {
      updated['needs_relogin'] = true
      updated['needs_relogin_reason'] = `连续 ${fails} 次刷新失败: 刷新响应缺少 accessToken`
    }
    await upsert(updated)
    const errorText = '刷新响应缺少 accessToken'
    return { account: updated, ok: false, error: updated['needs_relogin'] ? (updated['needs_relogin_reason'] as string) : errorText }
  }
  updated['access_token'] = accessToken
  const newRefresh = str(data, 'refreshToken') || str(data, 'refresh_token')
  if (newRefresh) updated['refresh_token'] = newRefresh
  const expiresAt =
    normTsValue(data['expiresAt']) ??
    normTsValue(data['expires_at']) ??
    (Number.isFinite(Number(data['expiresIn']))
      ? now() + Number(data['expiresIn']) * 1000
      : Number.isFinite(Number(data['expires_in']))
        ? now() + Number(data['expires_in']) * 1000
        : null)
  if (expiresAt !== null) updated['expiresAt'] = expiresAt
  const authRaw = isPlainObject(updated['auth_raw']) ? updated['auth_raw'] : {}
  const refreshExpiresAt =
    normTsValue(data['refreshExpiresAt']) ??
    normTsValue(data['refresh_expires_at']) ??
    normTsValue(authRaw['refreshExpiresAt']) ??
    (Number.isFinite(Number(data['refreshExpiresIn']))
      ? now() + Number(data['refreshExpiresIn']) * 1000
      : Number.isFinite(Number(data['refresh_expires_in']))
        ? now() + Number(data['refresh_expires_in']) * 1000
        : null)
  if (refreshExpiresAt !== null) updated['refreshExpiresAt'] = refreshExpiresAt
  const sessionState = str(data, 'sessionState') || str(data, 'session_state')
  if (sessionState) updated['sessionState'] = sessionState
  const tokenType = str(data, 'tokenType') || str(data, 'token_type')
  if (tokenType) updated['token_type'] = tokenType
  const refreshedDomain = str(data, 'domain')
  if (refreshedDomain) updated['domain'] = refreshedDomain
  updated['refreshedAt'] = now()
  delete updated['needs_relogin']
  delete updated['needs_relogin_reason']
  delete updated['refresh_fail_count']
  delete updated['refresh_retry_at']
  await upsert(updated)
  // 官方 fetchAccounts 行为（5.13.2 common2.js）：刷新成功后立即用新 token
  // GET /v2/accounts 激活会话——跳过该步会被业务网关判为未激活会话并拒收。
  // 只读、失败静默（激活失败不推翻刷新本身）。
  try {
    // 注意：官方 fetchAccounts 的 /v2/accounts 不带 plugin 前缀（与 refresh 路径不同）
    const accountsUrl = `${variantApiEndpoint(variantOf(updated))}/v2/accounts`
    await http(accountsUrl, 'GET', undefined, {
      ...buildAuthHeaders(updated),
      ...(updated['domain'] ? { 'X-Domain': String(updated['domain']) } : {}),
    })
  } catch {}
  // 5.13.2 适配预研：上报响应中已知字段之外的新键名（只上报键名，不含值）
  const observedNewKeys = Object.keys(isPlainObject(data) ? data : {}).filter((key) => !KNOWN_REFRESH_FIELDS.has(key))
  return { account: updated, ok: true, ...(observedNewKeys.length > 0 ? { observedNewKeys } : {}) }
}

/** Stale = missing expiry, expired, or remaining < lazyRefreshHours. */
export function isTokenStale(account: WbAccount, lazyRefreshHours: number, at = nowMs()): boolean {
  const expiresAt = normTsValue(account['expiresAt'])
  if (expiresAt === null) return true
  return at >= expiresAt || expiresAt - at < lazyRefreshHours * 3_600_000
}

export async function ensureFreshToken(
  account: WbAccount,
  upsert: (updated: WbAccount) => void,
  lazyRefreshHours = 24,
  deps: RefreshDeps = {},
): Promise<WbAccount> {
  if (!isTokenStale(account, lazyRefreshHours)) return account
  if (!getStr(account, 'refresh_token')) return account
  const result = await refreshAccountToken(account, upsert, deps)
  return result.account
}

export interface KeepaliveRow {
  email: string
  accountId?: string
  status: 'ok' | 'failed' | 'missing_rt'
  /** true = 频控类瞬时失败（保活流程应调度一次延迟重试） */
  transient?: boolean
  error?: string
  /** 刷新响应中出现的新字段名（5.13.2 适配观察，只含键名不含值） */
  observedNewKeys?: string[]
}

/**
 * Daily keepalive: `keepaliveDays <= 0` refreshes unconditionally (avoids
 * server pruning idle refresh sessions, historically causing 12153); otherwise
 * only accounts within the window. Missing refresh token → needs_relogin.
 */
export async function runKeepaliveCycle(
  accounts: WbAccount[],
  config: { keepaliveDays?: number },
  upsert: (updated: WbAccount) => void,
  deps: RefreshDeps = {},
): Promise<{ checked: number; refreshed: KeepaliveRow[] }> {
  const keepDays = config.keepaliveDays ?? 0
  const at = (deps.now ?? nowMs)()
  const refreshed: KeepaliveRow[] = []
  for (const account of accounts) {
    const email = getStr(account, 'email') ?? accountDisplayNameOf(account)
    const accountId = getStr(account, 'id')
    const expiresAt = normTsValue(account['expiresAt'])
    const stale = keepDays <= 0 || expiresAt === null || expiresAt - at < keepDays * 86_400_000
    if (!stale) continue
    if (!getStr(account, 'refresh_token')) {
      const updated: WbAccount = {
        ...account,
        needs_relogin: true,
        needs_relogin_reason: '缺少 refresh token，无法保活，需重新登录',
      }
      upsert(updated)
      refreshed.push({ email, status: 'missing_rt' })
      continue
    }
    const result = await refreshAccountToken(account, upsert, deps)
    refreshed.push(
      result.ok
        ? { email, accountId, status: 'ok', ...(result.observedNewKeys?.length ? { observedNewKeys: result.observedNewKeys } : {}) }
        : { email, accountId, status: 'failed', transient: result.transient === true, error: getStr(result.account, 'needs_relogin_reason') ?? result.error ?? '刷新失败' },
    )
  }
  return { checked: accounts.length, refreshed }
}

function accountDisplayNameOf(account: WbAccount): string {
  return getStr(account, 'nickname') ?? getStr(account, 'uid') ?? 'unknown'
}
