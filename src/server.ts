/**
 * wb-desktop HTTP servers.
 * - Control plane (UI + REST): 127.0.0.1 only — a local single-user desktop
 *   app follows workbuddy-switch's loopback model; it has NO auth by design.
 * - LAN data plane (default :9527 on 0.0.0.0): forwards /v1/* to the gateway
 *   ONLY — every handler enforces the virtual key, and nothing else (UI,
 *   accounts, configs) is reachable through it. WB_LAN_PORT=0 disables.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import {
  checkinCycle,
  growthCycle,
  importLocal,
  oauth,
  pushLog,
  queryCredit,
  recentLogs,
  refreshOne,
  removeAccount,
  switchTo,
  travelCycle,
  travelStatusPage,
} from './app.ts'
import { accountMeta, getStr } from './core/account.ts'
import { defaultCheckinConfig } from './core/checkin.ts'
import { KILO_DEFAULT_BASE_URL, deriveKiloFirstPick, kiloModelHint, kiloUpstreamId, probeKiloPool } from './core/kilo.ts'
import { currentAccounts, loadAccounts, readConfig, readList, writeConfig, dataFile } from './store.ts'

// Bundled by esbuild (build.mjs define); in tsx dev mode falls back to reading the file.
declare const __UI_HTML__: string | undefined
declare const __APP_VERSION__: string | undefined
import { activeGatewayAccount, disableKilo, disableZai, fetchZaiQuota, gatewayConfig, handleGateway, maskSecret, probeModel, recentUsage, refreshRemoteRules, saveGatewayConfig, syncKiloModels, syncModelCatalog, syncZaiModels, usageSummary, type ModelInfo, type ZaiQuota } from './gateway.ts'
import { startBackgroundLoops } from './loops.ts'
import { getTraceFile, loadTracesFromDisk, recentTraces, setTraceFile } from './core/trace.ts'

const startedAt = Date.now()
let controlPort = 0

// zai 套餐额度 30s 缓存：额度查询无需每次都打上游；失败不缓存便于立即重试
const ZAI_QUOTA_CACHE_MS = 30_000
let zaiQuotaCache: { value: ZaiQuota; expiresAt: number } | null = null

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 16 * 1024 * 1024) throw new Error('请求体过大')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return undefined
  return JSON.parse(text) as Record<string, unknown>
}

function replyJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const pathName = url.pathname
  const method = req.method ?? 'GET'
  try {
    if (method === 'GET' && (pathName === '/' || pathName === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(typeof __UI_HTML__ !== 'undefined' ? __UI_HTML__ : (await import('node:fs')).readFileSync(new URL('./ui.html', import.meta.url), 'utf8'))
      return
    }
    if (await handleGateway(req, res, url)) return
    if (!pathName.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
      return
    }
    const route = pathName.replace(/^\/api/, '') || '/'
    const body = method === 'POST' || method === 'DELETE' ? ((await readJsonBody(req)) ?? {}) : {}

    if (route === '/login/start' && method === 'POST') {
      const variant = body['variant'] === 'ai' ? 'ai' : 'cn'
      const start = await oauth.oauthStart(variant)
      return replyJson(res, 200, start)
    }
    if (route === '/login/poll' && method === 'GET') {
      return replyJson(res, 200, await oauth.oauthPoll(url.searchParams.get('loginId') ?? ''))
    }
    if (route === '/accounts' && method === 'GET') {
      await loadAccounts()
      return replyJson(res, 200, { accounts: currentAccounts().map(accountMeta) })
    }
    const deleteMatch = /^\/accounts\/([A-Za-z0-9-]+)$/.exec(route)
    if (deleteMatch && method === 'DELETE') {
      return replyJson(res, (await removeAccount(deleteMatch[1]!)) ? 200 : 404, { ok: true })
    }
    if (route === '/accounts/import-local' && method === 'POST') {
      return replyJson(res, 200, await importLocal(body['variant'] === 'ai' ? 'ai' : 'cn'))
    }
    if (route === '/switch' && method === 'POST') {
      return replyJson(res, 200, await switchTo(String(body['id'] ?? ''), body['restart'] !== false))
    }
    const refreshMatch = /^\/refresh\/([A-Za-z0-9-]+)$/.exec(route)
    if (refreshMatch && method === 'POST') {
      return replyJson(res, 200, await refreshOne(refreshMatch[1]!))
    }
    if (route === '/credits' && method === 'GET') {
      await loadAccounts()
      const results = []
      for (const record of currentAccounts()) results.push(await queryCredit(record))
      return replyJson(res, 200, { results, generatedAt: Date.now() })
    }
    if (route === '/checkin/config' && method === 'GET') {
      return replyJson(res, 200, await readConfig('checkin-config.json', defaultCheckinConfig(false)))
    }
    if (route === '/checkin/config' && method === 'POST') {
      const current = await readConfig<Record<string, unknown>>('checkin-config.json', defaultCheckinConfig(false))
      const merged = { ...current, ...pickConfig(body, current) }
      await writeConfig('checkin-config.json', merged)
      return replyJson(res, 200, merged)
    }
    if (route === '/checkin/run' && method === 'POST') {
      return replyJson(res, 200, await checkinCycle(true))
    }
    if (route === '/checkin/logs' && method === 'GET') {
      return replyJson(res, 200, { logs: await readList('checkin-logs.json') })
    }
    if (route === '/travel/status' && method === 'GET') {
      return replyJson(res, 200, await travelStatusPage(url.searchParams.get('refresh') === '1'))
    }
    if (route === '/travel/config' && method === 'POST') {
      await writeConfig('travel-config.json', { enabled: body['enabled'] === true })
      return replyJson(res, 200, { enabled: body['enabled'] === true })
    }
    if (route === '/ack' && method === 'GET') {
      return replyJson(res, 200, await readConfig('ui-ack.json', { acknowledged: false }))
    }
    if (route === '/ack' && method === 'POST') {
      await writeConfig('ui-ack.json', { acknowledged: true, acknowledgedAt: Date.now() })
      return replyJson(res, 200, { acknowledged: true })
    }
    if (route === '/growth/run' && method === 'POST') {
      return replyJson(res, 200, await growthCycle(true))
    }
    if (route === '/travel/run' && method === 'POST') {
      return replyJson(res, 200, await travelCycle('dispatch', true))
    }
    if (route === '/travel/claim' && method === 'POST') {
      return replyJson(res, 200, await travelCycle('claim', true))
    }
    if (route === '/status' && method === 'GET') {
      const config = await gatewayConfig()
      await loadAccounts()
      const accounts = currentAccounts().map((account) => ({
        id: getStr(account, 'id'),
        name: getStr(account, 'email') ?? getStr(account, 'nickname') ?? 'unknown',
      }))
      const active = accounts.find((account) => account.id === config.activeAccountId)
      return replyJson(res, 200, {
        version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev',
        localPort: controlPort,
        lan: lanGatewayPort() > 0 ? { hosts: lanIPv4s(), port: lanGatewayPort() } : null,
        gateway: {
          hasKey: Boolean(config.virtualKey),
          models: (config.models ?? []).length,
          activeAccountId: config.activeAccountId ?? null,
          activeAccountName: active?.name ?? null,
        },
        startedAt,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      })
    }
    if (route === '/gateway/config' && method === 'GET') {
      const config = await gatewayConfig()
      await loadAccounts()
      return replyJson(res, 200, {
        ...config,
        // kilo 条目附备注与首选标记：首选由 deriveKiloFirstPick 从当前清单推导（随每次拉取自动更新），
        // 静态 hint 只提供抽奖排除与缺陷标注
        modelCatalog: (() => {
          const catalog = config.modelCatalog ?? []
          const preferredId = deriveKiloFirstPick(catalog.filter((entry) => entry.provider === 'kilo'))?.id ?? ''
          return catalog.map((entry) => {
            if (entry.provider !== 'kilo') return entry
            const hint = kiloModelHint(entry.id)
            return { ...entry, hint: { pick: entry.id === preferredId ? 'first' as const : hint.pick, note: hint.note } }
          })
        })(),
        // 完整 Key 永不下发控制面：只给脱敏回显与存在标志
        zaiApiKey: undefined,
        zaiApiKeyMasked: maskSecret(config.zaiApiKey),
        hasZaiKey: Boolean(config.zaiApiKey),
        lan: lanGatewayPort() > 0 ? { hosts: lanIPv4s(), port: lanGatewayPort() } : null,
        usage: recentUsage().slice(0, 100),
        summary: usageSummary(),
        accounts: currentAccounts().map((account) => ({
          id: getStr(account, 'id'),
          name: getStr(account, 'email') ?? getStr(account, 'nickname') ?? 'unknown',
          usable: typeof account['access_token'] === 'string' && String(account['access_token']).trim() !== '',
        })),
      })
    }
    if (route === '/gateway/config' && method === 'POST') {
      const patch: Record<string, unknown> = {}
      if (typeof body['activeAccountId'] === 'string' || body['activeAccountId'] === null) patch['activeAccountId'] = body['activeAccountId']
      if (Array.isArray(body['models'])) {
        // 全量编辑模型清单：保留既有条目元数据，新增记 manual，缺席即删除
        const current = await gatewayConfig()
        const meta = new Map((current.modelCatalog ?? []).map((entry) => [entry.id, entry]))
        patch['modelCatalog'] = (body['models'] as unknown[])
          .map((id) => String(id).trim())
          .filter((id: string) => id !== '')
          .map((id: string) => meta.get(id) ?? ({ id, source: 'manual', provider: id.startsWith('zai/') ? 'zai' : id.startsWith('kilo/') ? 'kilo' : 'wb' } satisfies ModelInfo))
      }
      if (body['thinking'] === 'default' || body['thinking'] === 'disabled') patch['thinking'] = body['thinking']
      // zai Key：字符串即保存（trim 非空才落盘），null/空串即清除；不回显
      if (typeof body['zaiApiKey'] === 'string' || body['zaiApiKey'] === null) {
        const key = typeof body['zaiApiKey'] === 'string' ? body['zaiApiKey'].trim() : ''
        patch['zaiApiKey'] = key === '' ? undefined : key
      }
      if (typeof body['zaiBaseUrl'] === 'string') patch['zaiBaseUrl'] = body['zaiBaseUrl'].trim()
      if (typeof body['kiloBaseUrl'] === 'string') patch['kiloBaseUrl'] = body['kiloBaseUrl'].trim()
      if (typeof body['rulesUrl'] === 'string') patch['rulesUrl'] = body['rulesUrl'].trim()
      if (Array.isArray(body['signatureRewrites'])) {
        const rewrites = body['signatureRewrites']
          .filter((r: unknown) => r !== null && typeof r === 'object')
          .map((r: { match?: unknown; replacement?: unknown }) => ({ match: String(r['match'] ?? ''), replacement: String(r['replacement'] ?? '') }))
          .filter((r: { match: string }) => r.match !== '')
        patch['signatureRewrites'] = rewrites
      }
      const saved = await saveGatewayConfig(patch)
      const { zaiApiKey: _secret, ...safeConfig } = saved
      return replyJson(res, 200, { ...safeConfig, zaiApiKeyMasked: maskSecret(saved.zaiApiKey), hasZaiKey: Boolean(saved.zaiApiKey) })
    }
    if (route === '/gateway/rules/refresh' && method === 'POST') {
      return replyJson(res, 200, await refreshRemoteRules())
    }
    if (route === '/gateway/models/sync' && method === 'POST') {
      const result = await syncModelCatalog()
      return replyJson(res, result.error !== undefined ? 503 : 200, result)
    }
    if (route === '/gateway/zai/models/sync' && method === 'POST') {
      const result = await syncZaiModels()
      return replyJson(res, result.error !== undefined ? 503 : 200, result)
    }
    if (route === '/gateway/zai/disable' && method === 'POST') {
      return replyJson(res, 200, await disableZai())
    }
    if (route === '/gateway/kilo/models/sync' && method === 'POST') {
      // 免费池零凭据：同步即拉 isFree 清单整体替换 kilo 条目
      const result = await syncKiloModels()
      return replyJson(res, result.error !== undefined ? 503 : 200, result)
    }
    if (route === '/gateway/kilo/disable' && method === 'POST') {
      return replyJson(res, 200, await disableKilo())
    }
    if (route === '/gateway/kilo/status' && method === 'GET') {
      // 免费池健康探测：取目录第一个 kilo 条目发 1-token 真实请求（零凭据零成本）
      const config = await gatewayConfig()
      const entry = (config.modelCatalog ?? []).find((entry) => entry.provider === 'kilo')
      if (!entry) return replyJson(res, 400, { error: '清单里没有 kilo 免费模型，请先「拉取免费模型」' })
      const probe = await probeKiloPool(config.kiloBaseUrl ?? KILO_DEFAULT_BASE_URL, kiloUpstreamId(entry.id))
      return replyJson(res, 200, { ...probe, model: entry.id, checkedAt: Date.now() })
    }
    if (route === '/gateway/zai/quota' && method === 'GET') {
      // 套餐额度查询：上游打点不必每次都发，30s 内存缓存；缓存只在成功时更新
      const config = await gatewayConfig()
      if (!config.zaiApiKey) return replyJson(res, 400, { error: '未配置 Zai API Key' })
      const now = Date.now()
      if (zaiQuotaCache && zaiQuotaCache.expiresAt > now && !('error' in zaiQuotaCache.value)) {
        return replyJson(res, 200, zaiQuotaCache.value)
      }
      const quota = await fetchZaiQuota(config)
      if ('error' in quota) return replyJson(res, 503, { error: quota.error })
      zaiQuotaCache = { value: quota, expiresAt: now + ZAI_QUOTA_CACHE_MS }
      return replyJson(res, 200, quota)
    }
    if (route === '/gateway/models/refresh' && method === 'POST') {
      const active = await activeGatewayAccount()
      if (!active.account) return replyJson(res, 503, { error: active.error })
      const config = await gatewayConfig()
      // 只探测 wb 条目：kilo/zai 走各自上游，wb 探测对它们必然 400 误判「不存在」并整批清除
      const candidates = [...new Set((config.modelCatalog ?? []).filter((entry) => entry.provider === 'wb' || entry.provider === undefined).map((entry) => entry.id))]
      const skippedNonWb = (config.modelCatalog ?? []).length - candidates.length
      const report: { id: string; available: boolean; note?: string }[] = []
      const kept: ModelInfo[] = []
      for (const candidate of candidates) {
        const result = await probeModel(active.account, candidate)
        report.push({ id: candidate, available: result.available, ...(result.note !== undefined ? { note: result.note } : {}) })
        // 仅上游确认不存在（400 service info not found）才移除；临时错误原样保留
        if (result.exists !== false) {
          const meta = (config.modelCatalog ?? []).find((entry) => entry.id === candidate)
          if (meta) kept.push(meta)
        }
      }
      await saveGatewayConfig({ modelCatalog: kept })
      return replyJson(res, 200, { models: kept.map((entry) => entry.id), report, skippedNonWb })
    }
    if (route === '/gateway/key/rotate' && method === 'POST') {
      const saved = await saveGatewayConfig({ virtualKey: `wb-${crypto.randomUUID().replace(/-/g, '')}` })
      const { zaiApiKey: _secret, ...safeConfig } = saved
      return replyJson(res, 200, { ...safeConfig, zaiApiKeyMasked: maskSecret(saved.zaiApiKey), hasZaiKey: Boolean(saved.zaiApiKey) })
    }
    if (route === '/logs' && method === 'GET') {
      return replyJson(res, 200, { logs: recentLogs() })
    }
    if (route === '/trace' && method === 'GET') {
      // 结构化追踪（已强制脱敏）：401 现场、refresh/激活完整响应、耗时、trigger 来源
      return replyJson(res, 200, { traces: recentTraces(), file: getTraceFile() })
    }
    return replyJson(res, 404, { error: `unknown path: ${route}` })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[wb] 请求处理失败: ${message}`, error instanceof Error ? error.stack : '')
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: message }))
    } else {
      res.end()
    }
  }
}

function pickConfig(body: Record<string, unknown>, current: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(current)) {
    if (key in body) out[key] = body[key]
  }
  return out
}

/** Non-loopback IPv4s of this machine, RFC1918 private ranges first — the
 * first entry is the best LAN-endpoint guess (VPN/fake-ip adapters sort last). */
function lanIPv4s(): string[] {
  const all: string[] = []
  for (const list of Object.values(networkInterfaces()))
    for (const net of list ?? [])
      if (net.family === 'IPv4' && !net.internal) all.push(net.address)
  const isPrivate = (ip: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
  return [...all].sort((a, b) => Number(isPrivate(b)) - Number(isPrivate(a)))
}

/** First non-loopback IPv4 of this machine, for the LAN endpoint hint. */
function lanIPv4(): string | undefined {
  return lanIPv4s()[0]
}

function lanGatewayPort(): number {
  return Number(process.env.WB_LAN_PORT ?? 9527)
}

/**
 * LAN-facing data-plane listener: forwards /v1/* to the gateway only (the
 * virtual key is enforced inside every gateway handler). The UI, the local
 * control plane and account data are never reachable through it.
 */
export async function startLanGateway(port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://lan')
        if (!(await handleGateway(req, res, url))) {
          res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: { message: 'not found: LAN listener serves /v1/* only', type: 'invalid_request_error' } }))
        }
      })().catch(() => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: { message: 'internal error', type: 'api_error' } }))
        }
      })
    })
    server.on('error', reject)
    server.listen(port, host, () => resolve())
  })
  console.log(`wb-desktop: lan gateway http://${host === '0.0.0.0' ? (lanIPv4() ?? host) : host}:${port}/v1`)
}

export async function startServer(port: number): Promise<void> {
  controlPort = port
  // trace 落盘路径注入 + 从磁盘恢复历史（重启不丢现场，这是定位 401 的前提）
  setTraceFile(dataFile('trace.jsonl'))
  await loadTracesFromDisk().catch(() => {})
  await new Promise<void>((resolve, reject) => {
    const server = createServer((req, res) => void handle(req, res))
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => {
      console.log(`wb-desktop: http://127.0.0.1:${port}`)
      resolve()
    })
  })
  if (lanGatewayPort() > 0) await startLanGateway(lanGatewayPort(), process.env.WB_LAN_HOST || '0.0.0.0')
  pushLog('info', 'wb-desktop 已启动')
  startBackgroundLoops()
}
