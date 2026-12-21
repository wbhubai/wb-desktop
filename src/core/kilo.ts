/**
 * Kilo 免费车道 outbound：直连 Kilo AI 公共网关（ai-gateway.kilo.ai）的
 * `isFree:true` 免费模型池。零凭据——无 Key、无登录态、无客户端指纹伪装，
 * 请求形状即标准 OpenAI chat/completions（stream:true SSE，`: KILO …` 注释
 * 行为调度保活，OpenAI SSE 解析天然跳过）。
 *
 * 边界与披露（README「使用声明」与模型卡徽章同款表述）：免费池由上游单方面
 * 提供，可能限流、收费或下线；上游声明 prompt 可能被记录用于改进服务，
 * 该车道只适合非敏感内容。
 *
 * 实现说明：行为规格参考对 dsh-our-free-model（MIT）Kilo 车道的公开文档
 * 分析与真实网关响应；本文件为独立 TypeScript 实现，不含其代码。
 */
import type { ModelInfo } from '../gateway.ts'

export const KILO_MODEL_PREFIX = 'kilo/'
export const KILO_DEFAULT_BASE_URL = 'https://ai-gateway.kilo.ai/api/v1'
const LISTING_TIMEOUT_MS = 15000

/** 诚实自标识：免费池不要求伪装，公开声明插件身份是协议礼貌。 */
function kiloHeaders(): Record<string, string> {
  return {
    accept: 'application/json',
    'user-agent': 'wb-desktop (+https://github.com/wbhubai/wb-desktop)',
    'http-referer': 'https://kilo.ai/',
    'x-title': 'WorkBuddy Account Hub',
  }
}

/** 推理回合头：通配 accept（SSE）+ 同款归因，无任何授权材料。 */
export function kiloTurnHeaders(): Record<string, string> {
  return {
    accept: '*/*',
    'content-type': 'application/json',
    'user-agent': 'wb-desktop (+https://github.com/wbhubai/wb-desktop)',
    'http-referer': 'https://kilo.ai/',
    'x-title': 'WorkBuddy Account Hub',
  }
}

/** zai/ 同款前缀卫生：上游 id 若已带本车道前缀则去重，目录 id 恒为 kilo/<mid>。 */
export function kiloUpstreamId(model: string): string {
  return model.startsWith(KILO_MODEL_PREFIX) ? model.slice(KILO_MODEL_PREFIX.length) : model
}

// ------------------------------------------------------------- 模型清单

interface KiloListingRow {
  id?: unknown
  name?: unknown
  isFree?: unknown
  context_length?: unknown
  top_provider?: { context_length?: unknown; max_completion_tokens?: unknown } | undefined
  architecture?: { input_modalities?: unknown } | undefined
  supported_parameters?: unknown
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

function boolArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

/** 单行目录构建（纯函数，单测直测字段映射）。 */
export function kiloCatalogEntry(row: KiloListingRow): ModelInfo | null {
  const upstreamId = asString(row.id)
  if (upstreamId === '' || row.isFree !== true) return null
  const params = boolArray(row.supported_parameters)
  const modalities = boolArray(row.architecture?.input_modalities)
  return {
    id: KILO_MODEL_PREFIX + upstreamId,
    name: asString(row.name) || upstreamId,
    contextWindow: asNumber(row.context_length) ?? asNumber(row.top_provider?.context_length),
    maxOutputTokens: asNumber(row.top_provider?.max_completion_tokens),
    images: modalities.includes('image'),
    toolCall: params.includes('tools'),
    tags: ['免费'],
    source: 'remote',
    provider: 'kilo',
  }
}

/**
 * 拉取 Kilo 免费池清单：GET {base}/models → 过滤 isFree → 去重 → 加 kilo/ 前缀。
 * 上游不可达/响应变形一律返回 error 不抛异常（调用方保留上次缓存）。
 */
export async function fetchKiloCatalog(baseUrl: string): Promise<{ models: ModelInfo[]; error?: string }> {
  let response: Response
  try {
    response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      headers: kiloHeaders(),
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
    })
  } catch (error) {
    return { models: [], error: `Kilo 清单拉取失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (!response.ok) {
    return { models: [], error: `Kilo 清单拉取失败：HTTP ${response.status}` }
  }
  let payload: { data?: unknown }
  try {
    payload = (await response.json()) as { data?: unknown }
  } catch {
    return { models: [], error: 'Kilo 清单响应不是有效 JSON' }
  }
  if (!Array.isArray(payload.data)) {
    return { models: [], error: 'Kilo 清单响应缺少 data 数组（上游协议可能变化）' }
  }
  const seen = new Set<string>()
  const models: ModelInfo[] = []
  for (const raw of payload.data as KiloListingRow[]) {
    const entry = kiloCatalogEntry(raw)
    if (!entry || seen.has(entry.id)) continue
    seen.add(entry.id)
    models.push(entry)
  }
  return { models }
}

// ------------------------------------------------------------- 池子探测

export interface KiloProbeResult {
  ok: boolean
  /** HTTP 状态；网络层失败（超时/连接拒绝）为 null */
  status: number | null
  latencyMs: number
  model: string
  error?: string
}

const PROBE_TIMEOUT_MS = 10_000

/**
 * 免费池健康探测：对指定模型发 1-token 真实请求（零凭据零成本）。
 * 永不抛异常——所有失败都折叠进 ok:false + 可读 error，调用方直接渲染。
 */
export async function probeKiloPool(baseUrl: string, upstreamModel: string): Promise<KiloProbeResult> {
  const startedAt = Date.now()
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: kiloTurnHeaders(),
      body: JSON.stringify({ model: upstreamModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - startedAt
    if (response.ok) return { ok: true, status: response.status, latencyMs, model: upstreamModel }
    const text = await response.text().catch(() => '')
    const detail = normalizeKiloErrorBody(text).slice(0, 200)
    return { ok: false, status: response.status, latencyMs, model: upstreamModel, error: detail !== '' ? detail : `HTTP ${response.status}` }
  } catch (error) {
    const latencyMs = Date.now() - startedAt
    const message = error instanceof Error && error.name === 'TimeoutError'
      ? `探测超时（${PROBE_TIMEOUT_MS / 1000}s 无响应）`
      : `探测失败：${error instanceof Error ? error.message : String(error)}`
    return { ok: false, status: null, latencyMs, model: upstreamModel, error: message }
  }
}

// ------------------------------------------------------------- 实测备注

export interface KiloModelHint {
  /** avoid=不建议（自动路由落点抽奖）；null=中性。「first」由推导层 deriveKiloFirstPick 计算，不进静态规则 */
  pick: 'avoid' | null
  note: string
}

/**
 * 静态标注层（稳定语义的排除与缺陷标注，给 UI 备注列用）：
 * - `kilo-auto/free`/`openrouter/free` 是自动路由=落点抽奖（实测路由到
 *   Nvidia 被内容筛查拒 agent 提示词），排除出首选候选
 * - scaledown/toolcall 系必须带 tools 数组（纯聊天 400）
 * - `~` 前缀是别名（与其去 ~ 模型走同一饱和上游）
 * - 单模型缺陷标注（随实测快照维护，如上游路由损坏/思考消耗异常）
 * 池子组成会漂移（12-18→12-21 间 z-ai 系整体下架），规则只按 id 匹配、不与清单硬绑定。
 * 「首选」不在这里手选——由 deriveKiloFirstPick 从拉取到的清单数据推导。
 */
export function kiloModelHint(modelId: string): KiloModelHint {
  const id = kiloUpstreamId(modelId)
  if (id === 'kilo-auto/free' || id === 'openrouter/free') return { pick: 'avoid', note: '自动路由 · 落点抽奖（不建议 agent 日常）' }
  if (id === 'nvidia/nemotron-3-ultra-550b-a55b:free') return { pick: null, note: '上游路由损坏（400），暂不可用' }
  if (id === 'nvidia/nemotron-3.5-lightning:free') return { pick: null, note: '思考消耗大：小 max_tokens 下正文易为空' }
  if (id.startsWith('scaledown/') || id.includes('toolcall')) return { pick: null, note: '必须带 tools 数组（纯聊天 400）' }
  if (id.startsWith('~')) return { pick: null, note: '别名 · 与去 ~ 模型同上游' }
  return { pick: null, note: '' }
}

/**
 * 首选推导（纯函数，随每次拉取自动更新）：排除自动路由抽奖后，
 * 按上下文窗口降序取第一（并列按 id 稳定排序）。无手选、无硬编码模型 id——
 * 清单变了推荐自动跟着变。单模型缺陷仍以备注形式同行展示，由使用者自行参考。
 */
export function deriveKiloFirstPick(entries: ModelInfo[]): ModelInfo | null {
  const candidates = entries.filter((entry) => kiloModelHint(entry.id).pick !== 'avoid')
  if (candidates.length === 0) return null
  return candidates.slice().sort((a, b) =>
    ((b.contextWindow ?? 0) - (a.contextWindow ?? 0)) || String(a.id).localeCompare(String(b.id)),
  )[0] ?? null
}

// ------------------------------------------------------------- 思考强度

export interface KiloEffortMenu {
  /** 可选档位（不含 off；off 由 offable 表达） */
  levels: string[]
  default: string
  /** false = 实测该模型/路由不可关思考（请求关闭档会 400 或被忽略） */
  offable: boolean
}

const KILO_BASE_MENU: KiloEffortMenu = { levels: ['low', 'medium', 'high'], default: 'high', offable: true }
/** 实测强制思考的家族：请求关闭返回 400，菜单不含 off 档（2026-10 实测快照）。 */
const KILO_REASONING_MANDATORY = [/^stepfun\//, /^liquid\//, /^thinkingmachines\//]
/** 自动路由：接受参数但照样思考，off 档无意义。 */
const KILO_NO_DISABLE_IDS = new Set(['kilo-auto/free', 'openrouter/free'])

export function kiloEffortMenu(upstreamId: string): KiloEffortMenu {
  const mandatory = KILO_REASONING_MANDATORY.some((re) => re.test(upstreamId)) || KILO_NO_DISABLE_IDS.has(upstreamId)
  return mandatory ? { levels: ['low', 'medium', 'high'], default: 'high', offable: false } : KILO_BASE_MENU
}

/**
 * 计算该回合的 reasoning 参数。原则与上游实测对齐：**绝不发一条必败请求**——
 * 想关但模型不可关时统一降为最低档（low，与抑制意图同向），非法档位回退菜单默认，
 * 而不是硬发 off。
 *
 * @param wanted 客户端请求里的 reasoning_effort（字符串）或其他来源的档位表达
 * @param disableThinking 网关全局「思考=关闭」偏好
 */
export function kiloReasoningPatch(upstreamId: string, wanted: unknown, disableThinking: boolean): Record<string, unknown> {
  const menu = kiloEffortMenu(upstreamId)
  // 客户端可能传字符串档位，也可能传 reasoning:{effort} 对象——两层都兜住
  const raw = typeof wanted === 'string'
    ? wanted
    : wanted && typeof wanted === 'object' && typeof (wanted as Record<string, unknown>)['effort'] === 'string'
      ? (wanted as Record<string, unknown>)['effort'] as string
      : undefined
  const wish = raw === undefined ? undefined : raw.toLowerCase()
  const wantsOff = wish === 'disabled' || wish === 'off' || wish === 'none' || (disableThinking && wish === undefined)
  if (wantsOff) {
    if (menu.offable) return { reasoning: { enabled: false } }
    // 不可关模型：任何关闭意图（显式 off/disabled/none、全局开关）统一降为最低档——
    // 给默认 high 只会拉长首包等待，与抑制思考的意图背道而驰
    return { reasoning: { effort: 'low' } }
  }
  let level = menu.default
  if (wish !== undefined) {
    if (wish === 'minimal') level = 'low'
    else if (menu.levels.includes(wish)) level = wish
  }
  return { reasoning: { effort: level } }
}

// ------------------------------------------------------------- 错误信封

/**
 * Kilo 错误信封整形：OpenRouter 风格 `{error:{code,error_type,metadata:{raw}}}`。
 * 归一成 wb 网关 mapUpstreamError 可读的 `{error:{message,type}}` 文本：
 * - `PAID_MODEL_AUTH_REQUIRED`（付费 id 无凭据）→ 明确「不在免费池」的请求错误
 * - 内容审核拦截（moderation/flagged/filtered）→ 请求错误而非传输故障
 * - `metadata.raw` 内嵌 JSON 与 provider_name 并入消息，保留诊断信息
 * 返回值直接作为 errorText 交给既有 mapUpstreamError(status, text, retry-after)。
 */
export function normalizeKiloErrorBody(bodyText: string): string {
  let parsed: {
    error?: { message?: unknown; code?: unknown; error_type?: unknown; metadata?: { raw?: unknown; provider_name?: unknown } }
  }
  try {
    parsed = JSON.parse(bodyText) as typeof parsed
  } catch {
    return bodyText
  }
  const err = parsed.error
  if (!err || typeof err !== 'object') return bodyText
  const parts: string[] = []
  const message = asString(err.message)
  if (message !== '') parts.push(message)
  const code = asString(err.code) || asString(err.error_type)
  if (code === 'PAID_MODEL_AUTH_REQUIRED') {
    return parts.length > 0 ? `${parts.join(' ')}（该模型不在 Kilo 免费池：付费模型需要凭据）` : '该模型不在 Kilo 免费池（付费模型需要凭据）'
  }
  const provider = asString(err.metadata?.provider_name)
  if (provider !== '') parts.push(`provider: ${provider}`)
  const raw = err.metadata?.raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const inner = JSON.parse(raw) as { error?: { message?: unknown } }
      const innerMessage = inner.error && typeof inner.error.message === 'string' ? inner.error.message : ''
      if (innerMessage !== '') parts.push(innerMessage)
    } catch {
      parts.push(raw.slice(0, 200))
    }
  }
  return parts.length > 0 ? parts.join(' | ') : bodyText
}

// ------------------------------------------------------------- 流式方言

interface OpenAiChunkShape {
  choices?: { delta?: Record<string, unknown> }[]
  usage?: unknown
}

/**
 * Kilo 的思考增量走 OpenRouter 风格 `delta.reasoning`，wb 网关的翻译/聚合层
 * 只认 `delta.reasoning_content`。非破坏映射（缺 reasoning 时原样返回），
 * 供 /v1/messages 翻译器与非流式聚合在 kilo 路径上先过一遍。
 */
export function normalizeKiloChunk(chunk: unknown): unknown {
  if (!chunk || typeof chunk !== 'object') return chunk
  const c = chunk as OpenAiChunkShape
  const delta = c.choices?.[0]?.delta
  if (!delta || typeof delta !== 'object') return chunk
  const reasoning = delta['reasoning']
  if (typeof reasoning !== 'string' || 'reasoning_content' in delta) return chunk
  const rest = { ...delta }
  delete rest['reasoning']
  return {
    ...c,
    choices: [{ ...c.choices[0], delta: { ...rest, reasoning_content: reasoning } }, ...c.choices.slice(1)],
  }
}
