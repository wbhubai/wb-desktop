/**
 * 运行时事件日志环：app.ts 与 gateway.ts 共用的 200 条内存环形。
 * 独立成模块以避免 gateway → app 的循环依赖（gateway 需要记录 401 刷新链路，
 * 而 app 又依赖 gateway 的模块）。
 */
export type LogLevel = 'info' | 'warn' | 'error'

export interface LogEntry {
  ts: number
  level: LogLevel
  message: string
  detail?: unknown
}

const logRing: LogEntry[] = []

export function pushLog(level: LogLevel, message: string, detail?: unknown): void {
  const entry: LogEntry = { ts: Date.now(), level, message, ...(detail === undefined ? {} : { detail }) }
  logRing.push(entry)
  if (logRing.length > 200) logRing.splice(0, logRing.length - 200)
  if (level === 'error') console.error(`[wb] ${message}`, detail === undefined ? '' : JSON.stringify(detail))
  else console.log(`[wb] ${message}`)
}

export function recentLogs(): LogEntry[] {
  return [...logRing].reverse()
}
