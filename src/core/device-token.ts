/**
 * 官方 WorkBuddy 5.13.2 图灵盾（TuringShield）设备风控 token 桥接。
 *
 * 依据官方 5.13.2 `main/device-token.js` + `main/turing-sdk.js`：
 * - 官方通过 N-API 原生模块 `turing_sdk.node`（`channelId` 来自 product.json）获取 `v3:` 设备 token；
 * - 对发往产品域名的请求注入 `X-Device-Token`（`X-Device-Token-Error` 为降级说明头）；
 * - 其中三类路径有专门场景名与 2s 超时预算，超时仍回传 `X-Device-Token-Error: TIMEOUT`：
 *     checkin        `/billing/meter/(daily-checkin|checkin-activity-status)$`
 *     token-refresh  `/auth/token/refresh$`
 *     token-issue    `/auth/token(?:/wxide)?$`
 *   其余路径超时预算 3s，超时省略设备头；查询失败回传 `X-Device-Token-Error: <errorCode>`，
 *   返回空则回传 `TURING_UNAVAILABLE`。
 *
 * 缺少这两个头时，上游 idsvc 会把请求判为非官方客户端（token 盗用特征），进而吊销整条会话
 * （`Session has been revoked` / `refresh token revoked`）。这里直接复用本机官方客户端自带的
 * 原生库，按同一 channelId / productName 生成同源设备 token。
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { OFFICIAL_WB_APP_VERSION } from './variant.ts'

const DEFAULT_CHANNEL_ID = 109144
const REQUEST_TIMEOUT_MS = 15_000
const SPECIAL_BUDGET_MS = 2_000
const DEFAULT_BUDGET_MS = 3_000
const REFRESH_INTERVAL_MS = 300_000 // 官方 DEFAULT_REFRESH_INTERVAL_MS = 5 分钟

interface TuringNativeModule {
  isSupported(): boolean
  getLoadError(): string | null
  configure(...args: unknown[]): unknown
  fetchDeviceToken(options: Record<string, unknown>): Promise<string> | string
}

export interface DeviceTokenProviderDeps {
  /** 原生模块加载器（测试注入用） */
  loadModule?: (sdkDir: string) => TuringNativeModule
  now?: () => number
  /** 环境标识覆盖（测试用） */
  isTest?: boolean
  /** 覆盖 turing-sdk 目录探测（测试用） */
  sdkDir?: string
}

interface LoadedSdk {
  mod: TuringNativeModule
  configured: boolean
}

function findSdkDir(homeLocalAppData = process.env['LOCALAPPDATA']): { sdkDir: string; productJsonPath?: string } | undefined {
  const candidates: { sdkDir: string; productJsonPath?: string }[] = []
  const envDir = process.env['WB_TURING_SDK_DIR']?.trim()
  if (envDir) {
    candidates.push({
      sdkDir: envDir,
      productJsonPath: path.join(path.dirname(path.dirname(path.dirname(envDir))), 'cli', 'product.json'),
    })
  }
  if (homeLocalAppData) {
    const wbRoot = path.join(homeLocalAppData, 'Programs', 'WorkBuddy')
    const resBases: string[] = [path.join(wbRoot, 'resources')]
    const versionsDir = path.join(wbRoot, 'versions')
    try {
      const versions = fs.readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const v of versions) resBases.unshift(path.join(versionsDir, v, 'resources'))
    } catch { /* versions 目录不存在时用 resources 根目录 */ }
    for (const res of resBases) {
      const sdkDir = path.join(res, 'app.asar.unpacked', 'native', 'turing-sdk')
      const productJsonPath = path.join(res, 'app.asar.unpacked', 'cli', 'product.json')
      candidates.push({ sdkDir, productJsonPath })
    }
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c.sdkDir, 'build', 'Release', 'turing_sdk.node'))) return c
    } catch { /* continue */ }
  }
  return undefined
}

function readProductConfig(productJsonPath?: string): { channelId: number; productName: string; productVersion: string } {
  let channelId = DEFAULT_CHANNEL_ID
  let productName = 'WorkBuddy'
  let productVersion = OFFICIAL_WB_APP_VERSION
  if (productJsonPath) {
    try {
      const j = JSON.parse(fs.readFileSync(productJsonPath, 'utf8')) as Record<string, unknown>
      const cfg = (j['config'] as Record<string, unknown> | undefined)?.['turingSdk'] as Record<string, unknown> | undefined
      if (typeof cfg?.['channelId'] === 'number' && cfg['channelId'] > 0) channelId = cfg['channelId']
      if (typeof j['applicationName'] === 'string' && j['applicationName'].trim()) productName = j['applicationName'].trim()
      if (typeof j['productVersion'] === 'string' && j['productVersion'].trim()) productVersion = j['productVersion'].trim()
    } catch { /* 用默认配置 */ }
  }
  return { channelId, productName, productVersion }
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[^\x20-\x7E]/g, '').slice(0, 64).trim()
}

type Scenario = 'checkin' | 'token-refresh' | 'token-issue' | undefined

function classifyScenario(url: string): Scenario {
  let p = url
  try {
    p = new URL(url).pathname
  } catch {
    p = url.split('?')[0] ?? ''
  }
  p = p.replace(/\/+$/, '')
  if (/\/billing\/meter\/(daily-checkin|checkin-activity-status)$/.test(p)) return 'checkin'
  if (/\/auth\/token\/refresh$/.test(p)) return 'token-refresh'
  if (/\/auth\/token(?:\/wxide)?$/.test(p)) return 'token-issue'
  return undefined
}

export class DeviceTokenService {
  private sdk: LoadedSdk | null = null
  private initPromise: Promise<LoadedSdk | null> | null = null
  private refreshInFlight: Promise<string> | null = null
  private cachedToken = ''
  private cachedError: string | undefined
  private cachedAt = 0
  private timer: NodeJS.Timeout | null = null
  private readonly now: () => number
  private readonly loadModule: (sdkDir: string) => TuringNativeModule
  private readonly isTest: boolean

  constructor(private readonly deps: DeviceTokenProviderDeps = {}) {
    this.now = deps.now ?? (() => Date.now())
    this.isTest = deps.isTest ?? (Boolean(process.env['VITEST']) || process.env['WB_TURING_DISABLED'] === '1')
    this.loadModule = deps.loadModule ?? ((sdkDir: string) => {
      // 确保同目录 TuringShieldSDK.dll 可被 Windows 加载器找到
      process.env['PATH'] = `${sdkDir}${path.delimiter}${process.env['PATH'] ?? ''}`
      const baseFile = typeof __filename !== 'undefined' ? __filename : path.join(process.cwd(), 'wb-desktop.cjs')
      const req = createRequire(baseFile)
      return req(sdkDir) as TuringNativeModule
    })
  }

  private async ensureSdk(): Promise<LoadedSdk | null> {
    if (this.sdk?.configured) return this.sdk
    if (this.initPromise) return this.initPromise
    this.initPromise = (async () => {
      try {
        const found = this.deps.sdkDir ? { sdkDir: this.deps.sdkDir } : findSdkDir()
        if (!found) {
          this.cachedError = 'TURING_NOT_CONFIGURED'
          return null
        }
        const mod = this.loadModule(found.sdkDir)
        if (!mod.isSupported()) {
          this.cachedError = sanitizeHeaderValue(mod.getLoadError() ?? 'TURING_UNAVAILABLE') || 'TURING_UNAVAILABLE'
          return null
        }
        const cfg = readProductConfig(found.productJsonPath)
        mod.configure(cfg.channelId, cfg.productName, cfg.productVersion)
        this.sdk = { mod, configured: true }
        return this.sdk
      } catch (error) {
        this.cachedError = sanitizeHeaderValue(error instanceof Error ? error.message : String(error)) || 'TURING_UNAVAILABLE'
        return null
      } finally {
        this.initPromise = null
      }
    })()
    return this.initPromise
  }

  private fetchFresh(): Promise<string> {
    if (this.refreshInFlight) return this.refreshInFlight
    const p = (async () => {
      const sdk = await this.ensureSdk()
      if (!sdk) throw new Error(this.cachedError || 'TURING_NOT_CONFIGURED')
      try {
        const raw = await sdk.mod.fetchDeviceToken({
          usingCachedMessage: true,
          includesOutdatedMessage: true,
          includesDeviceInfo: true,
          timeoutMs: REQUEST_TIMEOUT_MS,
        })
        const token = typeof raw === 'string' ? raw.trim() : ''
        if (!token) {
          this.cachedError = 'TURING_UNAVAILABLE'
          throw new Error('TURING_UNAVAILABLE')
        }
        this.cachedToken = token
        this.cachedError = undefined
        this.cachedAt = this.now()
        return token
      } catch (error) {
        const code = sanitizeHeaderValue(error instanceof Error ? error.message : String(error)) || 'TURING_LOOKUP_FAILED'
        this.cachedError = code
        throw error
      }
    })().finally(() => {
      if (this.refreshInFlight === p) this.refreshInFlight = null
    })
    this.refreshInFlight = p
    return p
  }

  /** 预热设备 token 并开启 5 分钟后台保鲜（与官方 startBackgroundRefresh 一致）。 */
  startWarmup(): void {
    if (this.isTest || this.timer) return
    void this.fetchFresh().catch(() => {})
    this.timer = setInterval(() => {
      void this.fetchFresh().catch(() => {})
    }, REFRESH_INTERVAL_MS)
    this.timer.unref?.()
  }

  /** 读取设备 token 结果：有缓存立即返回（过期则后台软刷新），无缓存等待首次拉取或超时。 */
  private async getResult(budgetMs: number): Promise<{ token?: string; error?: string } | 'timeout'> {
    const sdk = await this.ensureSdk()
    if (!sdk) return { error: this.cachedError || 'TURING_NOT_CONFIGURED' }
    if (this.cachedToken) {
      if (this.now() - this.cachedAt >= REFRESH_INTERVAL_MS && !this.refreshInFlight) {
        void this.fetchFresh().catch(() => {})
      }
      return { token: this.cachedToken }
    }
    let timer: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetMs)
      timer.unref?.()
    })
    try {
      const res = await Promise.race([
        this.fetchFresh().then((token) => ({ token }), () => ({ error: this.cachedError || 'TURING_LOOKUP_FAILED' })),
        timeoutPromise,
      ])
      return res
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async headersFor(url: string): Promise<Record<string, string>> {
    if (this.isTest) return {}
    const scenario = classifyScenario(url)
    const budgetMs = scenario ? SPECIAL_BUDGET_MS : DEFAULT_BUDGET_MS
    const result = await this.getResult(budgetMs)
    if (result === 'timeout') {
      return scenario ? { 'X-Device-Token-Error': 'TIMEOUT' } : {}
    }
    const token = typeof result.token === 'string' ? result.token.trim() : ''
    if (token) return { 'X-Device-Token': token }
    const err = sanitizeHeaderValue(result.error ?? '') || 'TURING_UNAVAILABLE'
    return { 'X-Device-Token-Error': err }
  }
}

let shared: DeviceTokenService | null = null

export function getDeviceTokenService(): DeviceTokenService {
  if (!shared) shared = new DeviceTokenService()
  return shared
}

export function getDeviceTokenHeaders(url: string): Promise<Record<string, string>> {
  return getDeviceTokenService().headersFor(url)
}

/** 进程启动时预热一次（幂等），避免首次刷新/模型调用等冷启动设备 token。 */
export function warmupDeviceToken(): void {
  getDeviceTokenService().startWarmup()
}
