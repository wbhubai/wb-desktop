/**
 * Port of wbs `modules/refresh.rs` — token refresh with the mandatory
 * `X-Refresh-Token` / `X-Auth-Refresh-Source: plugin` headers, needs_relogin
 * marking on failure (retry-stop), lazy refresh and the daily keepalive cycle.
 */
import { buildAuthHeaders, getStr, upsertAccountIn, variantOf, type WbAccount } from './account.ts'
import { isPlainObject, nowMs } from './util.ts'
import type { HttpEnvelope, HttpFetcher } from './util.ts'
import { fetchHttp } from './util.ts'
import { codebuddyDomainFor, variantApiEndpoint, variantApiPrefix, type WbVariant } from './variant.ts'
import { sanitizeBodyText, trace } from './trace.ts'
import { getDeviceTokenHeaders } from './device-token.ts'

export interface RefreshDeps {
  http?: HttpFetcher
  now?: () => number
  /** 触发来源（gateway-401 / keepalive / manual / retry / credits），写入 trace 便于区分 */
  trigger?: string
  /** 族灭时「认领官方副本」的读取器（生产传 importFromAuthFile；不传=关闭该自愈路径） */
  readOfficialCredentials?: (variant: WbVariant) => Promise<WbAccount | undefined>
  /** 图灵盾设备风控头提供器（默认走本机官方 turing-sdk，测试可注入） */
  deviceTokenHeaders?: (url: string) => Promise<Record<string, string>>
}

export interface RefreshResult {
  account: WbAccount
  ok: boolean
  error?: string
  /** true = 频控/会话冲突类瞬时失败：不计连败、不标重登，由保活流程延迟自动重试 */
  transient?: boolean
  /** true = 族灭隔离失败：已按指数退避登记自动探测，服务端解封即自愈 */
  quarantined?: boolean
  /** 本次族灭建议的下次探测延迟（毫秒，随连败次数指数退避） */
  retryDelayMs?: number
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

/** 族灭类文案模式：上游把「整条 token family 已被服务端过期」包在各类错误码里返回。 */
const REVOKED_REFRESH_PATTERN = /invalid[ _-]?grant|revoked|refresh token (已失效|无效|被吊销)|token[ _-]?revoked/i

/** 频控类失败判定：已知拒绝码，或错误文案带频繁/限流语义。 */
export function isTransientRefreshFailure(code: number | null, message: string): boolean {
  // 永久失效优先于 12153 桶：上游会把 revoked/invalid_grant 包在 12153 码里返回——
  // 若按瞬时分流会陷入「5 分钟重试已死 refresh_token」的循环，且永不提示重新登录
  // （2026-12-21 会话吊销实案）
  if (REVOKED_REFRESH_PATTERN.test(message)) return false
  if (code !== null && TRANSIENT_REFRESH_CODES.has(code)) return true
  return /频繁|稍后再试|稍后重试|频率|rate[ _-]?limit/i.test(message)
}

/** 族灭类失败判定：RT 已被服务端吊销（多副本重用竞争/过期），换用更新副本才可能恢复。 */
export function isRevokedRefreshFailure(code: number | null, message: string): boolean {
  return REVOKED_REFRESH_PATTERN.test(message)
}

/**
 * 族灭后的自愈：官方客户端若与本工具共享同一账号且它先轮换过 RT，本地 auth 文件里
 * 就有更新的副本——认领它并重试一次，即可免人工重登（跟随主副本，workbuddy-manager#515
 * 同思路）。方向判定用 expiresAt：每次轮换都把到期时间推后，副本的 expiresAt 更晚才是
 * 更新的一方；认领更旧/相同的副本等于拿旧 RT 去重用，反而会亲手族灭，必须跳过。
 */
async function adoptOfficialCopy(
  account: WbAccount,
  variant: WbVariant,
  deps: RefreshDeps,
): Promise<WbAccount | undefined> {
  const reader = deps.readOfficialCredentials
  if (!reader) return undefined
  const official = await reader(variant)
  if (!official) return undefined
  const officialRt = getStr(official, 'refresh_token')
  if (!officialRt || officialRt === getStr(account, 'refresh_token')) return undefined
  // 副本必须属于同一账号：官方 auth 文件只存官方客户端「当前登录」的那一个账号，与本
  // 工具持有的多账号无必然对应——uid 不匹配就认领会把 A 账号的凭据写进 B 账号条目
  const officialUid = getStr(official, 'uid')
  const ourUid = getStr(account, 'uid')
  if (!officialUid || !ourUid || officialUid !== ourUid) return undefined
  const officialExpiresAt = normTsValue(official['expiresAt']) ?? -1
  const ourExpiresAt = normTsValue(account['expiresAt']) ?? -1
  if (officialExpiresAt <= ourExpiresAt) return undefined
  return {
    ...official,
    id: getStr(account, 'id'),
    uid: getStr(account, 'uid') ?? getStr(official, 'uid'),
    variant,
    createdAt: account['createdAt'] ?? official['createdAt'],
  }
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

/** 原生节奏续期间隔：官方桌面客户端 app.asar 内置 25 分钟自动刷新保鲜（15e5ms）。 */
export const NATIVE_REFRESH_INTERVAL_MS = 25 * 60_000

/** 原生节奏续期（方案 C）调度判定：模仿官方客户端「高频刷新保鲜」的会话维持方式。
 * - needs_relogin 的账号交给隔离自愈按指数退避探测，此处不抢
 * - refresh_retry_at 未到期的账号处于隔离/频控退避期，跳过避免喂无效信号
 * - uid 命中官方 auth 当前持有账号时跳过：官方客户端自带 25 分钟/活跃/401 刷新，
 *   双写同一轮换 RT 会互踢并触发 invalid_grant revoked（2026-12-25 对照实证） */
export function nativeCadenceShouldRefresh(account: WbAccount, now = Date.now(), officialOwnedUids?: ReadonlySet<string>): boolean {
  const uid = getStr(account, 'uid')
  if (uid && officialOwnedUids?.has(uid)) return false
  if (account['needs_relogin'] === true) return false
  const retryAt = Number(account['refresh_retry_at'])
  if (Number.isFinite(retryAt) && retryAt > now) return false
  return Boolean(getStr(account, 'refresh_token'))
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

/**
 * 族灭（12153 revoked）隔离退避：服务端会周期性解除隔离（12-24/25 观测 2h~40h 不等），
 * 解封后同一 refresh token 即可恢复——因此族灭后按指数退避自动探测，解封即刻自愈，
 * 无需人工重登。30 分钟起、每次翻倍、6 小时封顶，把无效重试信号压到最低。
 */
export function quarantineBackoffMs(fails: number): number {
  const base = 30 * 60_000
  return Math.min(base * 2 ** Math.max(0, fails - 1), 6 * 3_600_000)
}

/**
 * 单飞：同一账号同时只允许一个刷新在途，其余调用复用在途结果。RT 是一次性轮换
 * 语义——两个并发刷新必然「一成功（轮换）+ 一重用（旧 RT）」，服务端判定重用
 * 即作废整条 token family（2026-12-24 生产实证：keepalive 与 credits 链路曾对
 * 同一账号 1 秒内并发刷新；同类案例 workbuddy-manager#515 的 single-flight 修复）。
 */
const inFlightRefreshes = new Map<string, Promise<RefreshResult>>()

function refreshFlightKey(account: WbAccount): string {
  return getStr(account, 'id') ?? getStr(account, 'uid') ?? getStr(account, 'email') ?? 'unknown'
}

export function refreshAccountToken(
  account: WbAccount,
  upsert: (updated: WbAccount) => void,
  deps: RefreshDeps = {},
): Promise<RefreshResult> {
  const key = refreshFlightKey(account)
  const inFlight = inFlightRefreshes.get(key)
  if (inFlight) {
    trace({
      category: 'refresh',
      event: 'single-flight-joined',
      account: getStr(account, 'nickname') ?? getStr(account, 'email') ?? getStr(account, 'uid') ?? 'unknown',
      trigger: deps.trigger,
    })
    return inFlight
  }
  const flight = doRefreshAccountToken(account, upsert, deps).finally(() => {
    inFlightRefreshes.delete(key)
  })
  inFlightRefreshes.set(key, flight)
  return flight
}

async function doRefreshAccountToken(
  account: WbAccount,
  upsert: (updated: WbAccount) => void,
  deps: RefreshDeps = {},
  allowAdopt = true,
): Promise<RefreshResult> {
  const http = deps.http ?? fetchHttp
  const now = deps.now ?? nowMs
  const variant = variantOf(account)
  const updated: WbAccount = { ...account }
  const refreshToken = getStr(updated, 'refresh_token')
  const who = getStr(account, 'nickname') ?? getStr(account, 'email') ?? getStr(account, 'uid') ?? 'unknown'
  const startedAt = now()
  if (!refreshToken) {
    updated['needs_relogin'] = true
    updated['needs_relogin_reason'] = '缺少 refresh token，无法刷新，需重新登录'
    // 必须等待写盘：upsert 是异步持久化，不 await 会让连续两次刷新的落盘顺序不确定
    await upsert(updated)
    trace({ category: 'refresh', event: 'missing-refresh-token', account: who, trigger: deps.trigger })
    return { account: updated, ok: false, error: updated['needs_relogin_reason'] as string }
  }
  const url = refreshUrl(variant)
  const deviceHeaders = await (deps.deviceTokenHeaders ?? getDeviceTokenHeaders)(url)
  const response = await http(url, 'POST', {}, { ...refreshHeaders(updated, refreshToken), ...deviceHeaders })
  const code = codeOf(response)
  const durationMs = now() - startedAt
  if (code !== 0 && code !== 200) {
    const message = str(response, 'message') || str(response, 'msg') || '未知错误'
    // 失败现场完整记录：服务端到底说了什么（脱敏后），这是 revoked 判定的唯一依据
    trace({
      category: 'refresh',
      event: 'failed',
      account: who,
      trigger: deps.trigger,
      status: typeof code === 'number' ? code : undefined,
      durationMs,
      upstreamBody: sanitizeBodyText(JSON.stringify(response)),
      error: String(message).slice(0, 300),
    })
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
    // 族灭（多副本重用竞争/过期）先尝试认领官方更新副本再判死：浏览器登录页/官方
    // 客户端持有的旧 RT 一旦被使用即族灭整条 family，跟随最新副本是唯一免重登自愈路径
    if (allowAdopt && isRevokedRefreshFailure(code, message)) {
      const adopted = await adoptOfficialCopy(updated, variant, deps)
      if (adopted) {
        trace({ category: 'refresh', event: 'adopt-official-copy', account: who, trigger: deps.trigger })
        await upsert(adopted)
        // 只重试一次：认领后的刷新若仍族灭，按正常失败计数走向重登（不再递归认领）
        return await doRefreshAccountToken(adopted, upsert, deps, false)
      }
    }
    const fails = Number.isFinite(Number(updated['refresh_fail_count'])) ? Number(updated['refresh_fail_count']) + 1 : 1
    updated['refresh_fail_count'] = fails
    // 族灭隔离：登记指数退避的自动探测时刻（服务端解封后该次探测即自愈）
    const quarantined = isRevokedRefreshFailure(code, message)
    let retryDelayMs: number | undefined
    if (quarantined) {
      retryDelayMs = quarantineBackoffMs(fails)
      updated['refresh_retry_at'] = now() + retryDelayMs
    }
    if (fails >= REFRESH_FAIL_THRESHOLD) {
      updated['needs_relogin'] = true
      updated['needs_relogin_reason'] = `连续 ${fails} 次刷新失败(code=${code ?? '空'}): ${message}${quarantined && retryDelayMs ? `（隔离中，约 ${Math.round(retryDelayMs / 60_000)} 分钟后自动探测解封）` : ''}`
    }
    await upsert(updated)
    const errorText = `刷新失败(code=${code ?? '空'}): ${message}`
    return {
      account: updated,
      ok: false,
      error: updated['needs_relogin'] ? (updated['needs_relogin_reason'] as string) : errorText,
      ...(quarantined ? { quarantined: true, retryDelayMs } : {}),
    }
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
  if (refreshedDomain) updated['domain'] = codebuddyDomainFor(refreshedDomain, variantOf(updated))
  updated['refreshedAt'] = now()
  delete updated['needs_relogin']
  delete updated['needs_relogin_reason']
  delete updated['refresh_fail_count']
  delete updated['refresh_retry_at']
  await upsert(updated)
  // 官方 fetchAccounts 行为（5.13.2 common2.js）：刷新成功后立即用新 token
  // GET /v2/accounts 激活会话——跳过该步会被业务网关判为未激活会话并拒收。
  // 只读、失败静默（激活失败不推翻刷新本身），但结果必须留痕（此前完全黑盒）。
  const activateStartedAt = now()
  let activateStatus: number | undefined
  let activateError: string | undefined
  try {
    // 注意：官方 fetchAccounts 的 /v2/accounts 不带 plugin 前缀（与 refresh 路径不同）
    const accountsUrl = `${variantApiEndpoint(variantOf(updated))}/v2/accounts`
    const activateResponse = await http(accountsUrl, 'GET', undefined, {
      ...buildAuthHeaders(updated),
      ...(updated['domain'] ? { 'X-Domain': String(updated['domain']) } : {}),
    })
    const activateCode = codeOf(activateResponse)
    if (typeof activateCode === 'number') activateStatus = activateCode
  } catch (error) {
    activateError = error instanceof Error ? error.message : String(error)
  }
  trace({
    category: 'activate',
    event: activateError !== undefined ? 'activate-error' : 'activate-done',
    account: who,
    trigger: deps.trigger,
    ...(activateStatus !== undefined ? { status: activateStatus } : {}),
    durationMs: now() - activateStartedAt,
    ...(activateError !== undefined ? { error: activateError.slice(0, 300) } : {}),
  })
  trace({
    category: 'refresh',
    event: 'succeeded',
    account: who,
    trigger: deps.trigger,
    status: typeof code === 'number' ? code : undefined,
    durationMs,
    // 成功响应里出现了哪些字段（只记键名，不含值）
    upstreamBody: sanitizeBodyText(JSON.stringify(Object.keys(isPlainObject(data) ? data : {}))),
  })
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
  /** true = 族灭隔离失败（按指数退避自动探测解封） */
  quarantined?: boolean
  /** 建议的下次探测延迟（毫秒） */
  retryDelayMs?: number
  error?: string
  /** 刷新响应中出现的新字段名（5.13.2 适配观察，只含键名不含值） */
  observedNewKeys?: string[]
}

/**
 * Daily keepalive: `keepaliveDays <= 0` refreshes unconditionally; otherwise
 * only accounts within the window. Missing refresh token → needs_relogin.
 * 2026-12-24 默认窗口改为 7 天（checkin.ts）——闲置剪枝风险在 ≥24h 粒度未观测到，
 * 但 ~23 天闲置是否触发服务端剪枝未知；若再现「临近自然过期前整族失效」，优先怀疑
 * 剪枝并把窗口调小。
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
        : {
            email,
            accountId,
            status: 'failed',
            transient: result.transient === true,
            quarantined: result.quarantined === true,
            retryDelayMs: result.retryDelayMs,
            error: getStr(result.account, 'needs_relogin_reason') ?? result.error ?? '刷新失败',
          },
    )
  }
  return { checked: accounts.length, refreshed }
}

function accountDisplayNameOf(account: WbAccount): string {
  return getStr(account, 'nickname') ?? getStr(account, 'uid') ?? 'unknown'
}
