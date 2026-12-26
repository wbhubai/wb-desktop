/**
 * 结构化追踪日志（trace）：为定位上游拒绝（APISIX 401 / refresh revoked）提供
 * 落盘、可关联、强制脱敏的事件记录。
 *
 * 设计要点：
 * - 强制脱敏靠结构化 denylist（键名匹配），不依赖"记得别记"
 * - 请求头只记键名清单，不记值（Authorization 等一律不落）
 * - body 截断，绝不记录 prompt/messages 内容
 * - JSONL 落盘（复用 error-log 的行数上限模式），重启不丢
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const TRACE_MAX_LINES = 2000
export const TRACE_BODY_MAX_CHARS = 500

/** 键名匹配即脱敏：覆盖 token/密钥/凭据/会话类字段 */
const SENSITIVE_KEY_PATTERN = /token|secret|key|authorization|cookie|password|credential|session|signature/i

/** body 里出现这些字段名，整个值直接丢弃（prompt 内容绝不入 trace） */
const FORBIDDEN_BODY_KEYS = /^(prompt|messages|system|content|input|tools)$/i

export type TraceCategory = 'gateway-request' | 'gateway-401' | 'refresh' | 'activate' | 'failover'

export interface TraceEvent {
  ts: number
  category: TraceCategory
  event: string
  correlationId?: string
  account?: string
  model?: string
  trigger?: string
  status?: number
  durationMs?: number
  /** 上游响应头白名单（仅键名，不含 Set-Cookie 等值） */
  upstreamHeaderNames?: string[]
  /** 我们发出的请求头键名清单（只有键名） */
  requestHeaderNames?: string[]
  /** 上游响应体（已脱敏+截断） */
  upstreamBody?: string
  /** token 新鲜度：距上次刷新多少秒 */
  tokenAgeSec?: number
  error?: string
}

export const REDACTED = '[redacted]'

/** 递归脱敏：键名命中 denylist 的值替换；命中禁止键的值直接丢弃 */
export function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth-limit]'
  if (typeof value === 'string') return value.length > TRACE_BODY_MAX_CHARS ? `${value.slice(0, TRACE_BODY_MAX_CHARS)}…[truncated]` : value
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitize(item, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_BODY_KEYS.test(key)) continue
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : sanitize(item, depth + 1)
  }
  return out
}

/** body 文本脱敏：尝试 JSON 解析后按结构脱敏；非 JSON 则按正则抹除凭据形态 */
export function sanitizeBodyText(text: string): string {
  const trimmed = text.slice(0, TRACE_BODY_MAX_CHARS * 4)
  try {
    const parsed = JSON.parse(trimmed)
    return JSON.stringify(sanitize(parsed)).slice(0, TRACE_BODY_MAX_CHARS)
  } catch {
    return trimmed
      // Bearer / 长串凭据
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${REDACTED}`)
      .replace(/\b(wb-[0-9a-f]{16,}|sk-[A-Za-z0-9]{16,})\b/gi, REDACTED)
      // 敏感键的任意键值形态：JSON("k":"v") / key="v" / key=v / key: v
      // （测试曾抓到 key="value" 形态漏网——凭据泄漏，故覆盖全形态）
      .replace(
        /\b([A-Za-z_]*(?:token|secret|key|authorization|cookie|password|credential|session|signature)[A-Za-z_]*)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,&;]+)/gi,
        (_match, key: string, sep: string) => `${key}${sep}${REDACTED}`,
      )
      .slice(0, TRACE_BODY_MAX_CHARS)
  }
}

/** 只保留响应头键名（值一律不落，避免 Set-Cookie/凭据泄漏） */
export function headerNames(headers: Headers | Record<string, string> | undefined): string[] {
  if (!headers) return []
  const names = headers instanceof Headers ? [...headers.keys()] : Object.keys(headers)
  return names.map((name) => name.toLowerCase()).sort()
}

const traceRing: TraceEvent[] = []

/** 落盘串行链：trace 可能从并发的异步流程（网关请求/刷新/保活）同时触发，而落盘是
 * 读-改-写整文件——不排队的话后一次 rename 会覆盖前一次刚写入的条目（丢 trace）。 */
let traceWriteChain: Promise<void> = Promise.resolve()

/** 记录一条 trace：入内存环 + 异步落盘（失败静默，绝不影响主流程） */
export function trace(event: Omit<TraceEvent, 'ts'> & { ts?: number }): void {
  const entry: TraceEvent = { ts: event.ts ?? Date.now(), ...event }
  traceRing.push(entry)
  if (traceRing.length > TRACE_MAX_LINES) traceRing.splice(0, traceRing.length - TRACE_MAX_LINES)
  traceWriteChain = traceWriteChain.then(() => appendTraceToDisk(entry)).catch(() => {})
}

export function recentTraces(): TraceEvent[] {
  return [...traceRing].reverse()
}

export function clearTraces(): void {
  traceRing.length = 0
}

let traceFile = ''

/** 测试接缝：指定落盘路径（生产由 server 启动时注入 dataFile('trace.jsonl')） */
export function setTraceFile(file: string): void {
  traceFile = file
}

export function getTraceFile(): string {
  return traceFile
}

async function appendTraceToDisk(entry: TraceEvent): Promise<void> {
  if (traceFile === '') return
  const lines: TraceEvent[] = []
  if (existsSync(traceFile)) {
    const text = await readFile(traceFile, 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        lines.push(JSON.parse(line) as TraceEvent)
      } catch {
        // 损坏行丢弃
      }
    }
  }
  lines.push(entry)
  const kept = lines.length > TRACE_MAX_LINES ? lines.slice(lines.length - TRACE_MAX_LINES) : lines
  const content = `${kept.map((item) => JSON.stringify(item)).join('\n')}\n`
  await mkdir(path.dirname(traceFile), { recursive: true })
  const tmp = `${traceFile}.tmp-${Math.random().toString(36).slice(2)}`
  await writeFile(tmp, content, 'utf8')
  try {
    await rename(tmp, traceFile)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/** 启动时从磁盘恢复（最近 TRACE_MAX_LINES 条） */
export async function loadTracesFromDisk(): Promise<void> {
  if (traceFile === '' || !existsSync(traceFile)) return
  const text = await readFile(traceFile, 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      traceRing.push(JSON.parse(line) as TraceEvent)
    } catch {
      // 损坏行丢弃
    }
  }
  if (traceRing.length > TRACE_MAX_LINES) traceRing.splice(0, traceRing.length - TRACE_MAX_LINES)
}
