/**
 * Business layer of the WorkBuddy desktop app — a direct port of the dsh
 * plugin's service methods onto the local store. All WorkBuddy/CodeBuddy
 * protocol logic lives in the vendored core layer (src/core/), ported file-by-file
 * from the project's dsh-plugin predecessor; it has zero external dependencies.
 */
import {
  accountMeta,
  buildAuthHeaders,
  deleteAccountFrom,
  findAccountIn,
  getStr,
  isEnvelope,
  upsertAccountIn,
  upsertCollectedAccount,
  variantOf,
  type WbAccount,
} from './core/account.ts'
import { OAuthFlow } from './core/oauth.ts'
import { authFileOwnerUid, importFromAuthFile, readAuthFile } from './core/auth-file.ts'
import { switchAccount, type SwitchDeps } from './core/switch.ts'
import { backupAuthFile } from './core/auth-file.ts'
import { closeWorkbuddy, isWorkbuddyRunning, launchWorkbuddy } from './core/process.ts'
import { ensureFreshToken, nativeCadenceShouldRefresh, quarantineBackoffMs, REFRESH_RETRY_DELAY_MS, refreshAccountToken, runKeepaliveCycle, type KeepaliveRow } from './core/refresh.ts'
import {
  apiBaseFor,
  creditResult,
  envelopeShortCircuit,
  extractNestedArray,
  isUnauthorized,
  legacyCreditCandidates,
  mergeResources,
  requestOrigin,
  resourceAuthHeaders,
  resourceSummary,
  usesThreeEndpointQuery,
  type ResourceSummary,
} from './core/credits.ts'
import {
  decideFromStatus,
  defaultCheckinConfig,
  dueAccounts,
  FAST_RETRY_MAX,
  isInactiveMessage,
  normalizeCheckinLogs,
  planNextDelay,
  windowMinutes,
  type CheckinConfig,
  type CheckinLogRow,
} from './core/checkin.ts'
import {
  mergeTravelCache,
  rollCacheToToday,
  travelDisplayLabel,
  classifyDepartError,
  type TravelCache,
  type TravelRecord,
} from './core/travel.ts'
import {
  buildChatActivityEvent,
  LOTTERY_DRAW_CAP,
  REPORT_PATH,
  parseLotteryChances,
  parseStreakFull,
  redeemableTiers,
  rollGrowthStateToToday,
  supportsGrowth,
  type GrowthDayState,
} from './core/growth.ts'
import { randomUUID } from 'node:crypto'
import { fetchHttp, isPlainObject, nowMs } from './core/util.ts'
import { listAt, recordAt, buildEntry } from './core/error-log.ts'
import { buildAccountObj, buildAuthObj, writeAccountToAuthFile } from './core/auth-file.ts'
import { supportsCheckin, supportsTravel, WORKBUDDY_API_ENDPOINT } from './core/variant.ts'
import { AUTH_BACKUP_DIR, dataFile, loadAccounts, currentAccounts, persistAccounts, readConfig, readList, readJson, writeConfig } from './store.ts'
import { pushLog } from './core/log.ts'

const CHECKIN_PREFIX = '/v2/billing/meter'
// wbs credits.rs 的套餐码表——官方 paid/free 端点自 2026-09 起强制要求 PackageCodes
const PAID_PACKAGE_CODES = [
  'TCACA_code_002_AkiJS3ZHF5', 'TCACA_code_023_4xbGhMrE6q', 'TCACA_code_026_BaESVICNoi', 'TCACA_code_027_0FCGVA6vSa',
  'TCACA_code_009_0XmEQc2xOf', 'TCACA_code_038_OhvqZtiPKr', 'TCACA_code_003_FAnt7lcmRT', 'TCACA_code_036_lupO5WgNdG',
]
const FREE_PACKAGE_CODES = [
  'TCACA_code_008_cfWoLwvjU4', 'TCACA_code_007_nzdH5h4Nl0', 'TCACA_code_028_NtpWi0jzXs', 'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr', 'TCACA_code_001_PqouKr6QWV', 'TCACA_code_006_DbXS0lrypC', 'TCACA_code_035_ArVxJcGDsm',
  'TCACA_code_037_WxOD3MpI2o', 'TCACA_code_039_KRcQj7wUat', 'TCACA_code_040_mi9rCYg46x',
]
const CHECKIN_API_AI_PREFIX = '/billing/meter'
const TRAVEL_PREFIX = '/activity/growth/buddy/travel'
const GROWTH_BUDDY_BASE = 'https://www.codebuddy.cn/activity/growth/buddy'
// growth 域（连登/抽奖/旅行）统一走 codebuddy.cn + web 指纹（与猫猫旅行同域）。
// 保留旧域的依据：官方桌面端日志无 activity/growth/* 调用记录（无官方基准可对齐），
// 且该域每日实证可用；官方客户端的签到/上报走 workbuddy.cn，与此处不同属正常差异。
const GROWTH_WEB_BASE = 'https://www.codebuddy.cn'

function travelHeaders(account: WbAccount): Record<string, string> {
  return {
    ...buildAuthHeaders(account),
    Accept: 'application/json',
    'x-client-platform': 'web',
    Origin: GROWTH_WEB_BASE,
    Referer: `${GROWTH_WEB_BASE}/profile/growth-center`,
  }
}

// 日志环下沉到 core/log.ts（gateway 的 401 刷新链路也需要记录，避免循环依赖）
export { pushLog, recentLogs } from './core/log.ts'

async function recordError(message: string, detail: unknown): Promise<void> {
  pushLog('error', message, detail)
  await recordAt(dataFile('error.log'), buildEntry('backend', message, JSON.stringify(detail ?? ''), nowMs(), 'wb-desktop', process.platform)).catch(() => {})
}

const cycleState = { checkinBusy: false, travelBusy: false, claimBusy: false, growthBusy: false, fastRetryBudget: FAST_RETRY_MAX, nextCheckinAt: 0 }
let lastKeepaliveDay = ''

export const oauth = new OAuthFlow(async (collected) => {
  await loadAccounts()
  const saved = upsertCollectedAccount(currentAccounts(), collected)
  await persistAccounts()
  return accountMeta(saved)
})

// --------------------------------------------------------------- checkin

function statusFromCheckinResponse(response: Record<string, unknown>, statusUnsupported: boolean): { ok: boolean; todayCheckedIn?: boolean; error?: string; statusUnsupported?: boolean } {
  const code = response['code']
  if (code !== 0 && code !== 200) {
    if (statusUnsupported) return { ok: false, statusUnsupported: true }
    const message = typeof response['message'] === 'string' ? response['message'] : typeof response['msg'] === 'string' ? response['msg'] : undefined
    return { ok: false, ...(message !== undefined ? { error: message } : {}) }
  }
  const data = (response['data'] ?? {}) as Record<string, unknown>
  return { ok: true, todayCheckedIn: data['today_checked_in'] === true || data['todayCheckedIn'] === true }
}

async function checkinRequest(account: WbAccount, suffix: string): Promise<Record<string, unknown>> {
  const variant = variantOf(account)
  if (isEnvelope(account, 'access_token')) {
    return { code: -2, message: '该账号凭据为 WorkBuddy 加密信封态，无法直接调用签到 / 积分 / Token 统计等接口；切换功能不受影响，如需上述功能请删除该账号后改用「OAuth 扫码添加」获取明文凭据。' }
  }
  const candidates = variant === 'ai' ? [`${CHECKIN_API_AI_PREFIX}${suffix}`, `${CHECKIN_PREFIX}${suffix}`] : [`${CHECKIN_PREFIX}${suffix}`]
  let response: Record<string, unknown> = {}
  for (const [index, path] of candidates.entries()) {
    // 签到域与官方客户端一致：官方 net-proxy 日志实证走 www.workbuddy.cn/v2/billing/meter/*（12-25 核对）
    const url = `${variantOf(account) === 'ai' ? 'https://www.workbuddy.ai' : WORKBUDDY_API_ENDPOINT}${path}`
    response = (await fetchHttp(url, 'POST', {}, buildAuthHeaders(account))) as Record<string, unknown>
    if (isUnauthorized(response) && getStr(account, 'refresh_token')) {
      // 从 store 取最新记录再刷：否则上一轮刷新轮换掉的 refresh_token 会被旧对象覆盖回旧值
      const id = getStr(account, 'id')
      const latest = id ? findAccountIn(currentAccounts(), id) ?? account : account
      const result = await refreshAccountToken(latest, persistUpdated, { trigger: 'checkin', ...REFRESH_SELF_HEAL })
      if (result.ok) response = (await fetchHttp(url, 'POST', {}, buildAuthHeaders(result.account))) as Record<string, unknown>
    }
    const code = response['code']
    if (code === 0 || code === 200 || index === candidates.length - 1) return response
    if (code !== 404) return response
  }
  return response
}

async function checkinAccount(account: WbAccount): Promise<{ result: string; error?: string; inactive?: boolean }> {
  if (!supportsCheckin(variantOf(account))) return { result: 'skipped', error: 'unsupported_variant' }
  // 接住刷新结果：store 里可能已写入新 token，后续请求必须用最新凭据
  account = await ensureFreshToken(account, persistUpdated, 24, { ...REFRESH_SELF_HEAL })
  const statusResponse = await checkinRequest(account, '/checkin-activity-status')
  const unsupported = variantOf(account) === 'cn' && (statusResponse['code'] === 404 || statusResponse['code'] === -1)
  const decision = decideFromStatus(statusFromCheckinResponse(statusResponse, unsupported))
  if (decision.action !== 'submit') {
    return decision.action === 'already' ? { result: 'already' } : { result: 'error', error: decision.error }
  }
  const submit = await checkinRequest(account, '/daily-checkin')
  const code = submit['code']
  const message = typeof submit['message'] === 'string' ? submit['message'] : ''
  if (code === 0 || code === 200) return { result: 'success' }
  if (message.includes('已签到') || message.toLowerCase().includes('repeat')) return { result: 'already' }
  if (variantOf(account) === 'ai' && isInactiveMessage(message)) return { result: 'inactive', inactive: true, error: message }
  await appendCheckinLog({ ts: Date.now(), accountId: getStr(account, 'id'), email: getStr(account, 'email'), variant: variantOf(account), result: 'error', error: message })
  pushLog('error', `签到失败：${getStr(account, 'email') ?? getStr(account, 'id') ?? '未知账号'}：${message}`)
  return { result: 'error', error: message }
}

async function appendCheckinLog(row: CheckinLogRow): Promise<void> {
  const logs = normalizeCheckinLogs([...(await readList<CheckinLogRow>('checkin-logs.json')), row])
  await writeConfig('checkin-logs.json', logs)
}

export async function checkinCycle(manual = false): Promise<unknown> {
  if (cycleState.checkinBusy) return manual ? { status: 'skipped', reason: 'already_running' } : undefined
  if (!manual && Date.now() < cycleState.nextCheckinAt) return { status: 'skipped', reason: 'waiting_next_cycle' }
  cycleState.checkinBusy = true
  try {
    const config = await readConfig<CheckinConfig>('checkin-config.json', defaultCheckinConfig(false))
    if (!config.enabled && !manual) return { status: 'disabled' }
    await loadAccounts()
    const win = windowMinutes(config)
    const eligible = currentAccounts()
      .filter((record) => supportsCheckin(variantOf(record)) && !config.excluded_account_ids.includes(getStr(record, 'id') ?? ''))
      .map((record) => ({ record, id: getStr(record, 'id') ?? undefined, displayName: getStr(record, 'email') ?? getStr(record, 'nickname') ?? 'unknown', excluded: false, supportsCheckin: true }))
    if (eligible.length === 0) return { status: 'skipped', reason: 'no_accounts' }
    const logs = await readList<CheckinLogRow>('checkin-logs.json')
    // 手动执行 = 强制检查全部符合条件账号（wbs run_checkin_all 语义）
    const due = manual ? eligible : dueAccounts(eligible, Date.now(), win, logs)
    if (!manual && due.length === 0) return { status: 'skipped', reason: 'nothing_due' }
    let failed = 0
    const rows: unknown[] = []
    for (const entry of due) {
      let result: Awaited<ReturnType<typeof checkinAccount>>
      // 单个账号抛异常（含结果写盘失败）不能拖累后面的账号，也不能跳过下面的重试排期
      try {
        result = await checkinAccount(entry.record)
        if (result.result === 'success' || result.result === 'already') {
          await appendCheckinLog({ ts: Date.now(), accountId: entry.id, email: entry.displayName, variant: variantOf(entry.record), result: result.result })
        }
      } catch (error) {
        result = { result: 'error', error: error instanceof Error ? error.message : String(error) }
      }
      if (result.result === 'error') failed += 1
      rows.push({ accountId: entry.id, email: entry.displayName, ...result })
    }
    const hadErrors = failed > 0
    const plan = planNextDelay(hadErrors, cycleState.fastRetryBudget, Date.now(), eligible, win, logs)
    cycleState.fastRetryBudget = hadErrors ? plan.budget : FAST_RETRY_MAX
    cycleState.nextCheckinAt = Date.now() + plan.delayMs
    pushLog(hadErrors ? 'warn' : 'info', `签到循环完成（${rows.length} 个账号，失败 ${failed}）`, { rows })
    return { status: 'ok', accounts: rows, _hadErrors: hadErrors }
  } finally {
    cycleState.checkinBusy = false
  }
}

// ---------------------------------------------------------------- credits

export async function queryCredit(account: WbAccount): Promise<ReturnType<typeof creditResult> | { ok: false; accountId: string | null; accountName: string; error: string }> {
  const short = envelopeShortCircuit(account)
  if (short) return short
  const now = Date.now()
  const variant = variantOf(account)
  const refreshed = await ensureFreshToken(account, persistUpdated, 24, { ...REFRESH_SELF_HEAL })
  const target = findAccountIn(currentAccounts(), getStr(refreshed, 'id') ?? '') ?? refreshed
  const base = apiBaseFor(target)
  const origin = requestOrigin(base)
  const summaries: ResourceSummary[] = []
  let unauthorized = false
  const sourceErrors: string[] = []
  if (usesThreeEndpointQuery(variant)) {
    const endpoints = [
      { path: '/billing/meter/get-user-resource-summary', body: {} },
      { path: '/billing/meter/get-user-resource-paid-packages', body: { PageNumber: 1, PageSize: 200, Status: [0, 3], PackageCodes: PAID_PACKAGE_CODES, NeedRenewInfo: true } },
      { path: '/billing/meter/get-user-resource-free-packages', body: { PageNumber: 1, PageSize: 200, Status: [0, 3], PackageCodes: FREE_PACKAGE_CODES } },
    ]
    for (const endpoint of endpoints) {
      const response = (await fetchHttp(`${base}${endpoint.path}`, 'POST', endpoint.body, resourceAuthHeaders(target, origin, buildAuthHeaders))) as Record<string, unknown>
      if (isUnauthorized(response)) unauthorized = true
      const packages = extractNestedArray(response, 'Packages')
      if (Array.isArray(packages)) summaries.push(...packages.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object').map((entry) => resourceSummary(entry, now)))
      else {
        const code = response['code']
        if (code !== 0 && code !== 200) sourceErrors.push(`${code ?? '?'}: ${String(response['msg'] ?? response['message'] ?? 'no data')}`)
      }
    }
    // 三个端点都报错时退回 legacy 端点
    if (summaries.length === 0 && sourceErrors.length > 0) {
      for (const path of legacyCreditCandidates(variant)) {
        const response = (await fetchHttp(`${base}${path}`, 'POST', { PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3] }, resourceAuthHeaders(target, origin, buildAuthHeaders))) as Record<string, unknown>
        const accounts = extractNestedArray(response, 'Accounts')
        if (Array.isArray(accounts)) {
          summaries.push(...accounts.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object').map((entry) => resourceSummary(entry, now)))
          break
        }
        if (response['code'] === 404) continue
        break
      }
    }
  } else {
    let response: Record<string, unknown> = {}
    for (const path of legacyCreditCandidates(variant)) {
      response = (await fetchHttp(`${base}${path}`, 'POST', { PageNumber: 1, PageSize: 100, ProductCode: 'p_tcaca', Status: [0, 3] }, resourceAuthHeaders(target, origin, buildAuthHeaders))) as Record<string, unknown>
      if (response['code'] === 404) continue
      break
    }
    if (isUnauthorized(response)) unauthorized = true
    const accounts = extractNestedArray(response, 'Accounts')
    if (Array.isArray(accounts)) summaries.push(...accounts.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object').map((entry) => resourceSummary(entry, now)))
  }
  if (unauthorized && getStr(target, 'refresh_token')) {
    const result = await refreshAccountToken(target, persistUpdated, { trigger: 'credits-401', ...REFRESH_SELF_HEAL })
    if (result.ok) return await queryCredit(result.account)
  }
  if (summaries.length === 0) {
    // 官方各资源端点都没有给出数据（如 20017 InternalError）——显示官方原因而不是误导性的 0
    const officialError = (sourceErrors[0] ?? '官方积分接口未返回数据').slice(0, 160)
    return { ok: false, accountId: getStr(target, 'id') ?? null, accountName: getStr(target, 'email') ?? getStr(target, 'nickname') ?? 'unknown', error: `官方接口暂不可用：${officialError}` }
  }
  return creditResult(target, mergeResources(summaries, []), Date.now())
}

function desktopSwitchDeps(): SwitchDeps {
  return {
    backup: (variant) => backupAuthFile(variant, AUTH_BACKUP_DIR),
    write: (account, variant) => writeAccountToAuthFile(account, variant),
    close: (variant, timeoutSecs) => closeWorkbuddy(variant, timeoutSecs),
    launch: (variant) => launchWorkbuddy(variant),
    isRunning: (variant) => isWorkbuddyRunning(variant),
  }
}

// ---------------------------------------------------------------- travel

interface TravelStatusResult {
  ok: boolean
  error?: string
  state?: string
  dailyLimitReached: boolean
  recordId?: number
  arriveAt?: number
  locationName?: string
  firstLocationId?: string | number
}

async function travelStatus(account: WbAccount): Promise<TravelStatusResult> {
  const base = GROWTH_WEB_BASE
  const headers = travelHeaders(account)
  const status = (await fetchHttp(`${base}${TRAVEL_PREFIX}/status`, 'GET', undefined, headers)) as Record<string, unknown>
  const statusCode = status['code']
  if (statusCode !== 0 && statusCode !== 200) {
    const message = typeof status['message'] === 'string' ? status['message'] : ''
    return { ok: false, error: `官方状态查询失败（code=${String(statusCode)}）${message}`.slice(0, 160), dailyLimitReached: false }
  }
  const data = (status['data'] ?? {}) as Record<string, unknown>
  const config = (await fetchHttp(`${base}${TRAVEL_PREFIX}/config`, 'GET', undefined, headers)) as Record<string, unknown>
  const configData = (config['data'] ?? {}) as Record<string, unknown>
  const locations = Array.isArray(configData['locations']) ? configData['locations'] : []
  const firstLocation = locations[0] as Record<string, unknown> | undefined
  return {
    ok: true,
    state: typeof data['state'] === 'string' ? data['state'] : undefined,
    dailyLimitReached: data['daily_limit_reached'] === true,
    ...(typeof data['record_id'] === 'number' ? { recordId: data['record_id'] } : {}),
    ...(typeof data['arrive_at'] === 'number' ? { arriveAt: data['arrive_at'] } : {}),
    ...(typeof data['location'] === 'object' && data['location'] !== null && typeof (data['location'] as Record<string, unknown>)['name'] === 'string' ? { locationName: (data['location'] as Record<string, unknown>)['name'] as string } : {}),
    ...(firstLocation && (typeof firstLocation['id'] === 'string' || typeof firstLocation['id'] === 'number') ? { firstLocationId: firstLocation['id'] } : {}),
  }
}

async function travelRequest(account: WbAccount, suffix: string, body: unknown): Promise<Record<string, unknown>> {
  return (await fetchHttp(`${GROWTH_WEB_BASE}${TRAVEL_PREFIX}${suffix}`, 'POST', body, travelHeaders(account))) as Record<string, unknown>
}

export async function travelCycle(mode: 'dispatch' | 'claim', manual = false): Promise<unknown> {
  const busyKey = mode === 'dispatch' ? 'travelBusy' : 'claimBusy'
  if (cycleState[busyKey]) return manual ? { status: 'skipped', reason: 'already_running' } : undefined
  const travelEnabled = (await readConfig<{ enabled?: boolean }>('travel-config.json', { enabled: false })).enabled === true
  if (!travelEnabled && !manual) return { status: 'disabled' }
  cycleState[busyKey] = true
  try {
    await loadAccounts()
    if (currentAccounts().length === 0) return { status: 'skipped', reason: 'no_accounts' }
    const today = new Date().toISOString().slice(0, 10)
    let cache = rollCacheToToday((await readJson<TravelCache>(dataFile('travel-cache.json'))) ?? { date: today, completed: false, results: {} }, today)
    const overlay: Record<string, TravelRecord> = {}
    const rows: Record<string, unknown>[] = []
    const rowOf = (account: WbAccount, outcome: string, extra: Record<string, unknown> = {}) => ({
      accountId: getStr(account, 'id'),
      name: getStr(account, 'email') ?? getStr(account, 'nickname') ?? 'unknown',
      outcome,
      ...extra,
    })
    for (const account of currentAccounts()) {
      const id = getStr(account, 'id') ?? ''
      if (!supportsTravel(variantOf(account))) {
        rows.push(rowOf(account, 'skipped', { reason: 'unsupported_variant' }))
        continue
      }
      if (isEnvelope(account, 'access_token')) {
        rows.push(rowOf(account, 'skipped', { reason: 'envelope_credentials' }))
        continue
      }
      const status = await travelStatus(account)
      if (!status.ok) {
        rows.push(rowOf(account, 'error', { error: status.error }))
        continue
      }
      if (status.state === 'traveling') {
        rows.push(rowOf(account, mode === 'dispatch' ? 'already-traveling' : 'waiting'))
        overlay[id] = { accountId: id, ok: true, state: 'traveling', at: Date.now(), ...(status.arriveAt !== undefined ? { arriveAt: status.arriveAt } : {}), ...(status.locationName !== undefined ? { locationName: status.locationName } : {}) }
      } else if (status.state === 'arrived') {
        if (mode !== 'claim') {
          rows.push(rowOf(account, 'arrived'))
        } else {
          const claim = await travelRequest(account, '/claim', status.recordId !== undefined ? { record_id: status.recordId } : {})
          if (claim['code'] === 0 || claim['code'] === 200) {
            overlay[id] = { accountId: id, ok: true, claimed: true, claimedAt: Date.now(), state: 'idle', at: Date.now() }
            rows.push(rowOf(account, 'claimed'))
          } else {
            rows.push(rowOf(account, 'error', { error: `领取失败（code=${String(claim['code'])}）` }))
          }
        }
      } else if (status.state === 'idle' && !status.dailyLimitReached && mode === 'dispatch') {
        const depart = await travelRequest(account, '/depart', { location_id: status.firstLocationId })
        if (depart['code'] === 0 || depart['code'] === 200) {
          overlay[id] = { accountId: id, ok: true, state: 'traveling', at: Date.now() }
          rows.push(rowOf(account, 'dispatched'))
        } else {
          // 无猫（含协议未同意）→ 同意协议 + 领养第一只（+300 积分），下一轮自动派出；
          // 领养门槛未达标（first_buddy 未完成）当日不再重试
          const message = typeof depart['message'] === 'string' ? depart['message'] : typeof depart['msg'] === 'string' ? depart['msg'] : ''
          if (classifyDepartError(typeof depart['code'] === 'number' ? depart['code'] : undefined, message) === 'no-buddy') {
            await fetchHttp(`${GROWTH_BUDDY_BASE}/agreement`, 'POST', { agree: true }, travelHeaders(account))
            const first = (await fetchHttp(`${GROWTH_BUDDY_BASE}/first`, 'POST', {}, travelHeaders(account))) as Record<string, unknown>
            const firstCode = first['code']
            if (firstCode === 0 || firstCode === 200) {
              overlay[id] = { accountId: id, ok: true, state: 'idle', at: Date.now(), message: '已领养 Buddy（+300 积分），下一轮自动派出' }
              rows.push(rowOf(account, 'adopted'))
            } else {
              rows.push(rowOf(account, 'adopt-skip', { reason: '领养门槛未达标（先完成活跃上报解锁 first_buddy）' }))
            }
          } else {
            rows.push(rowOf(account, 'error', { error: `派发失败（code=${String(depart['code'])}）` }))
          }
        }
      } else if (status.state === 'idle' && status.dailyLimitReached) {
        overlay[id] = { accountId: id, ok: true, claimed: true, skip: 'daily-limit', state: 'idle', message: '累了，明天再来吧', at: Date.now() }
        rows.push(rowOf(account, 'daily-limit'))
      } else if (status.state === 'idle') {
        rows.push(rowOf(account, mode === 'claim' ? 'idle' : 'no-action'))
      } else {
        rows.push(rowOf(account, 'error', { error: `未知状态 ${String(status.state)}` }))
      }
    }
    cache = mergeTravelCache(cache, overlay)
    await writeConfig('travel-cache.json', cache)
    pushLog('info', `旅行${mode === 'dispatch' ? '派发' : '领取'}：更新 ${Object.keys(overlay).length} 个账号`)
    return { status: 'ok', updated: Object.keys(overlay), accounts: rows }
  } finally {
    cycleState[busyKey] = false
  }
}

// ------------------------------------------------- 成长任务（活跃上报/连登/抽奖）

function growthHeaders(account: WbAccount): Record<string, string> {
  return { ...buildAuthHeaders(account), Accept: 'application/json', 'x-client-platform': 'web', Origin: GROWTH_WEB_BASE, Referer: `${GROWTH_WEB_BASE}/profile/growth-center` }
}

/**
 * 活跃上报（chat_request_send）：点亮连登 + 解锁领养前置任务。**必须用计费
 * 指纹**（单段 WorkBuddy UA、无 web 头）——web 指纹上报被服务端 200 静默丢弃
 * （wb 域 2026-10-13 实测：计费指纹 streak.days=1，web 指纹 days=0）。
 */
async function reportChatActivity(account: WbAccount): Promise<{ ok: boolean; error?: string }> {
  const uid = getStr(account, 'uid') ?? ''
  const now = nowMs()
  const conversationId = `wbdesk-${now}`
  const event = buildChatActivityEvent(uid, conversationId, now)
  // 上报域与官方客户端一致：官方 net-proxy 日志实证 https://www.workbuddy.cn/v2/report（12-25 核对）
  const response = (await fetchHttp(`${WORKBUDDY_API_ENDPOINT}${REPORT_PATH}`, 'POST', [event], {
    ...buildAuthHeaders(account),
    Accept: 'application/json',
    'user-agent': 'WorkBuddy/5.5.2',
  })) as Record<string, unknown>
  const code = response['code']
  if (code === 0 || code === 200) return { ok: true }
  const message = typeof response['message'] === 'string' ? response['message'] : typeof response['msg'] === 'string' ? response['msg'] : ''
  return { ok: false, error: `code=${String(code ?? '?')} ${message}`.trim().slice(0, 160) }
}

/**
 * 成长任务巡检（幂等，每号每天一轮）：活跃上报（点亮连登）→ 连登档位兑换
 * （非 locked 非 claimed 即兑）→ 抽奖次数抽完。全部零对话消耗。
 */
export async function growthCycle(manual = false): Promise<unknown> {
  if (cycleState.growthBusy) return manual ? { status: 'skipped', reason: 'already_running' } : undefined
  cycleState.growthBusy = true
  try {
    await loadAccounts()
    if (currentAccounts().length === 0) return { status: 'skipped', reason: 'no_accounts' }
    const today = new Date().toISOString().slice(0, 10)
    const state = rollGrowthStateToToday(
      (await readJson<GrowthDayState>(dataFile('growth-state.json'))) ?? { date: today, reported: {}, checked: {} },
      today,
    )
    const rows: Record<string, unknown>[] = []
    for (const account of currentAccounts()) {
      const id = getStr(account, 'id') ?? ''
      const name = getStr(account, 'email') ?? getStr(account, 'nickname') ?? 'unknown'
      const row: Record<string, unknown> = { accountId: id, name, outcome: 'ok' }
      if (!supportsGrowth(variantOf(account))) {
        rows.push({ ...row, outcome: 'skipped', reason: 'unsupported_variant' })
        continue
      }
      if (isEnvelope(account, 'access_token')) {
        rows.push({ ...row, outcome: 'skipped', reason: 'envelope_credentials' })
        continue
      }
      // 1) 活跃上报（每号每天 1 次，日活跃奖励按天去重）
      if (!state.reported[id]) {
        const report = await reportChatActivity(account)
        if (report.ok) {
          state.reported[id] = true
          row.reported = true
        } else {
          row.outcome = 'error'
          row.error = `活跃上报失败：${report.error}`
        }
      } else {
        row.reported = 'done'
      }
      // 2) 连登档位兑换
      const streakResponse = (await fetchHttp(`${GROWTH_WEB_BASE}/activity/growth/streak`, 'GET', undefined, growthHeaders(account))) as Record<string, unknown>
      const streak = parseStreakFull(streakResponse?.data)
      row.streakDays = streak.days
      const redeemed: string[] = []
      for (const tier of redeemableTiers(streak)) {
        const redeem = (await fetchHttp(`${GROWTH_WEB_BASE}/activity/growth/redeem`, 'POST', { tier, client_token: randomUUID() }, growthHeaders(account))) as Record<string, unknown>
        const code = redeem['code']
        if (code === 0 || code === 200) redeemed.push(tier)
        else row.redeemNote = `${tier} 兑换未成功（code=${String(code ?? '?')}）`
      }
      if (redeemed.length > 0) row.redeemed = redeemed
      // 3) 抽奖（次数来自连登兑换，抽完为止）
      const lotteryResponse = (await fetchHttp(`${GROWTH_WEB_BASE}/activity/growth/lottery/summary`, 'GET', undefined, growthHeaders(account))) as Record<string, unknown>
      let chances = parseLotteryChances(lotteryResponse?.data)
      const prizes: string[] = []
      let draws = 0
      while (chances > 0 && draws < LOTTERY_DRAW_CAP) {
        const draw = (await fetchHttp(`${GROWTH_WEB_BASE}/activity/growth/lottery/draw`, 'POST', { client_token: randomUUID() }, growthHeaders(account))) as Record<string, unknown>
        draws += 1
        if (draw['code'] === 0 || draw['code'] === 200) {
          chances -= 1
          prizes.push(JSON.stringify(draw['data'] ?? {}).slice(0, 120))
        } else {
          break
        }
      }
      if (draws > 0) {
        row.draws = draws
        row.prizes = prizes
      }
      state.checked[id] = true
      rows.push(row)
    }
    await writeConfig('growth-state.json', state)
    const abnormal = rows.filter((row) => row.outcome === 'error').length
    pushLog(abnormal > 0 ? 'warn' : 'info', `成长任务巡检完成（${rows.length} 个账号，异常 ${abnormal}）`, { rows })
    return { status: 'ok', accounts: rows }
  } finally {
    cycleState.growthBusy = false
  }
}

export async function travelStatusPage(refresh: boolean): Promise<unknown> {
  await loadAccounts()
  const today = new Date().toISOString().slice(0, 10)
  let cache = rollCacheToToday((await readJson<TravelCache>(dataFile('travel-cache.json'))) ?? { date: today, completed: false, results: {} }, today)
  if (refresh) {
    const overlay: Record<string, TravelRecord> = {}
    for (const record of currentAccounts()) {
      const id = getStr(record, 'id') ?? ''
      if (!supportsTravel(variantOf(record)) || isEnvelope(record, 'access_token')) continue
      const status = await travelStatus(record)
      if (!status.ok) continue
      if (status.state === 'traveling' || status.state === 'arrived') {
        overlay[id] = { accountId: id, ok: true, state: status.state, at: Date.now(), ...(status.arriveAt !== undefined ? { arriveAt: status.arriveAt } : {}), ...(status.locationName !== undefined ? { locationName: status.locationName } : {}) }
      }
    }
    cache = mergeTravelCache(cache, overlay)
    await writeConfig('travel-cache.json', cache)
  }
  return {
    enabled: (await readConfig<{ enabled?: boolean }>('travel-config.json', { enabled: false })).enabled === true,
    accounts: currentAccounts().map((record) => {
      const id = getStr(record, 'id') ?? ''
      const cached = cache.results[id]
      return {
        id,
        name: getStr(record, 'email') ?? getStr(record, 'nickname') ?? 'unknown',
        label: travelDisplayLabel(variantOf(record), cache, id, today),
        locationName: cached?.locationName ?? null,
      }
    }),
  }
}

// ------------------------------------------------------------- keepalive

export async function keepaliveDaily(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10)
  if (lastKeepaliveDay === today) return
  lastKeepaliveDay = today
  await loadAccounts()
  const config = await readConfig<CheckinConfig>('checkin-config.json', defaultCheckinConfig(false))
  const result = await runKeepaliveCycle(currentAccounts(), { keepaliveDays: config.keepalive_days }, persistUpdated, { trigger: 'keepalive', ...REFRESH_SELF_HEAL })
  pushLog('info', '保活完成', result)
  scheduleTransientRetries(result.refreshed)
}

// 失败账号的延迟自动重试（每账号一个 timer，重复调度不叠加）：
// - transient（频控）：固定 5 分钟，重试仍频控则不再叠加（下次保活兜底）
// - quarantined（族灭隔离）：按指数退避自动探测，服务端解封即自愈，无需人工重登
const transientRetryTimers = new Map<string, NodeJS.Timeout>()
type OfficialRootReader = (variant: 'cn' | 'ai') => Promise<Record<string, unknown> | undefined>

/** 官方 auth 当前持有的 uid 集合：这些账号的 RT 轮换由官方客户端主导，本工具不得自动拿旧副本探测/续期。 */
async function collectOfficialOwnedUids(accounts: WbAccount[], reader: OfficialRootReader): Promise<Set<string>> {
  const variants = new Set(accounts.map((acc) => variantOf(acc)))
  const uids = new Set<string>()
  for (const variant of variants) {
    try {
      const uid = authFileOwnerUid(await reader(variant))
      if (uid) uids.add(uid)
    } catch { /* auth 文件读取失败不阻断其它账号 */ }
  }
  return uids
}

function scheduleAccountRetry(id: string, delayMs: number, opts: { skipWhenHealthy?: boolean } = {}): void {
  if (transientRetryTimers.has(id)) return
  const t = setTimeout(async () => {
    transientRetryTimers.delete(id)
    try {
      await loadAccounts()
      // 隔离已被其它路径解除（如手动刷新成功）时跳过——省一次无效轮换
      if (opts.skipWhenHealthy) {
        const acc = findAccountIn(currentAccounts(), id)
        if (acc && acc['needs_relogin'] !== true) return
        // 官方持有账号不自动探测旧 RT：旧 RT 重用会把官方当前会话族一并吊销
        if (acc && (await collectOfficialOwnedUids([acc], (v) => readAuthFile(v))).size > 0) {
          pushLog('info', `隔离自动探测跳过：${getStr(acc, 'nickname') ?? id} 由官方客户端持有会话`)
          return
        }
      }
      await refreshOne(id)
    } catch (error: unknown) { pushLog('warn', '自动重试失败', { accountId: id, error: error instanceof Error ? error.message : String(error) }) }
  }, delayMs)
  t.unref?.()
  transientRetryTimers.set(id, t)
}

function scheduleTransientRetries(rows: KeepaliveRow[]): void {
  for (const row of rows) {
    if (!row.accountId) continue
    if (row.transient) scheduleAccountRetry(row.accountId, REFRESH_RETRY_DELAY_MS)
    else if (row.quarantined) scheduleAccountRetry(row.accountId, row.retryDelayMs ?? REFRESH_RETRY_DELAY_MS, { skipWhenHealthy: true })
  }
}

/** 重启兜底扫描：隔离重试 timer 是内存态，进程重启即丢——按账本里持久化的
 * refresh_retry_at 补一次到期探测（15 分钟周期由 loops 注册）。官方持有账号跳过。 */
export async function quarantineSweep(
  deps: { readOfficialRoot?: OfficialRootReader } = {},
): Promise<void> {
  await loadAccounts()
  const accounts = [...currentAccounts()]
  const officialUids = await collectOfficialOwnedUids(accounts, deps.readOfficialRoot ?? ((variant: 'cn' | 'ai') => readAuthFile(variant)))
  for (const acc of accounts) {
    if (acc['needs_relogin'] !== true) continue
    const uid = getStr(acc, 'uid')
    if (uid && officialUids.has(uid)) continue
    const retryAt = Number(acc['refresh_retry_at'])
    if (!Number.isFinite(retryAt) || retryAt > Date.now()) continue
    const id = getStr(acc, 'id')
    const who = getStr(acc, 'nickname') ?? id ?? 'unknown'
    if (!id || transientRetryTimers.has(id)) continue
    pushLog('info', `隔离探测（重启恢复调度）：${who}`)
    await refreshOne(id).catch(() => {})
  }
}

// ------------------------------------------------- 原生节奏续期（方案 C）

/** 原生节奏续期（每 25 分钟由 loops 调用）：模仿官方桌面客户端「25 分钟刷新保鲜」
 * 的会话维持方式。品牌 UA 由 buildAuthHeaders 注入；族灭/频控退避由
 * refresh_retry_at + 隔离自愈（quarantineSweep）接管，本循环跳过退避期账号。
 * 独占刷新权保护：官方 auth 文件当前持有的 uid 一律跳过（官方客户端自带 25 分钟/
 * 用户活跃/业务 401 刷新，即使它此刻未在运行，保存的会话下次启动也会继续使用该族
 * token）；其余未共享给官方客户端的账号照常 25 分钟续期。 */
export async function nativeCadenceRefresh(
  deps: { readOfficialRoot?: OfficialRootReader } = {},
): Promise<void> {
  await loadAccounts()
  const accounts = [...currentAccounts()]
  const officialUids = await collectOfficialOwnedUids(accounts, deps.readOfficialRoot ?? ((variant: 'cn' | 'ai') => readAuthFile(variant)))
  for (const acc of accounts) {
    if (!nativeCadenceShouldRefresh(acc, Date.now(), officialUids)) continue
    const result = await refreshAccountToken(acc, persistUpdated, { trigger: 'native', ...REFRESH_SELF_HEAL })
    if (!result.ok && !result.transient && !result.quarantined) {
      pushLog('warn', `原生节奏续期失败：${getStr(acc, 'nickname') ?? getStr(acc, 'id') ?? '?'}——${result.error ?? '未知原因'}`)
    }
  }
}

// ---------------------------------------------------------- account ops

/** 刷新统一注入：族灭（12153 revoked）时先认领官方客户端 auth 文件里的更新副本再判死 */
const REFRESH_SELF_HEAL = { readOfficialCredentials: importFromAuthFile }

async function persistUpdated(updated: WbAccount): Promise<void> {
  const accounts = currentAccounts()
  const existed = accounts.some((entry) => getStr(entry, 'id') === getStr(updated, 'id'))
  // miss 必须追加落盘而非静默跳过：服务端可能已完成 RT 轮换，丢掉新 token 会让
  // 磁盘 refresh_token 作废 → 后续刷新必然 revoked（与 gateway 401 回调同款防线）
  upsertAccountIn(accounts, updated)
  if (!existed) pushLog('warn', '刷新写回：账号不在内存账本中，已追加新记录后落盘')
  await persistAccounts()
}

export async function importLocal(variant: 'cn' | 'ai'): Promise<unknown> {
  await loadAccounts()
  const collected = await importFromAuthFile(variant)
  if (!collected) throw new Error('未读取到本地 WorkBuddy 登录信息')
  const saved = upsertCollectedAccount(currentAccounts(), collected)
  await persistAccounts()
  return { account: accountMeta(saved) }
}

export async function removeAccount(accountId: string): Promise<boolean> {
  await loadAccounts()
  const ok = deleteAccountFrom(currentAccounts(), accountId)
  // 用户显式删除：允许清空最后账号（否则账本守卫会拒绝「内存空覆盖非空磁盘」）
  if (ok) await persistAccounts({ allowEmptyOverwrite: true })
  return ok
}

export async function switchTo(accountId: string, restart: boolean): Promise<unknown> {
  await loadAccounts()
  return await switchAccount(currentAccounts(), accountId, { backupDir: AUTH_BACKUP_DIR, restart }, desktopSwitchDeps(), (message) => pushLog('info', message))
}

export async function refreshOne(accountId: string): Promise<unknown> {
  await loadAccounts()
  const account = findAccountIn(currentAccounts(), accountId)
  if (!account) throw new Error('账号不存在')
  const who = getStr(account, 'nickname') || getStr(account, 'email') || accountId
  const result = await refreshAccountToken(account, persistUpdated, { trigger: 'manual', ...REFRESH_SELF_HEAL })
  if (!result.ok) {
    // 失败必须进日志环：2026-12-21/22 会话被踢事件排查时日志环 0 条刷新记录，拖慢定位
    pushLog(result.transient ? 'warn' : 'error', `刷新失败：${who}——${result.error ?? '未知原因'}${result.transient ? '（5 分钟后自动重试一次）' : ''}`)
    // 族灭隔离：按指数退避登记自动探测，服务端解封即自愈（与保活行调度共用每账号单 timer）
    if (result.quarantined) scheduleAccountRetry(accountId, result.retryDelayMs ?? quarantineBackoffMs(1), { skipWhenHealthy: true })
  } else if (result.observedNewKeys?.length) {
    pushLog('info', `刷新响应出现新字段：${who} → ${result.observedNewKeys.join(', ')}（5.13.2 适配观察，仅键名）`)
  }
  return { ok: result.ok, error: result.error, account: accountMeta(result.account) }
}

export { accountMeta, listAt as listErrorLog, dataFile, atomicWriteJson, buildAccountObj, buildAuthObj, isPlainObject }
