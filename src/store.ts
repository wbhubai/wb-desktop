/**
 * Local persistence for the WorkBuddy desktop app: everything lives under
 * `~/.wb-hub/`. Unlike the dsh plugin (which split tokens into the dsh
 * credential store), the standalone app keeps FULL account records — tokens
 * included — in its own JSON files, mirroring workbuddy-switch's own model.
 * All writes are atomic (temp + rename, with Windows rename-race retries);
 * auth-file backups land in `~/.wb-hub/auth-backups/` with a retention cap.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { WbAccount } from './core/account.ts'

export const DATA_DIR = path.join(os.homedir(), '.wb-hub')
export const AUTH_BACKUP_DIR = path.join(DATA_DIR, 'auth-backups')

export function dataFile(name: string): string {
  return path.join(DATA_DIR, name)
}

export async function atomicWriteText(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${randomUUID()}`)
  await writeFile(tmp, content, 'utf8')
  const retryable = new Set(['EPERM', 'EBUSY', 'EACCES'])
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(tmp, file)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
      if (attempt >= 5 || !retryable.has(code)) {
        await rm(tmp, { force: true })
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt))
    }
  }
}

export async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await atomicWriteText(file, `${JSON.stringify(value, null, 2)}\n`)
}

export async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------------ accounts

let records: WbAccount[] = []
let recordsMtimeMs = -1

export async function loadAccounts(): Promise<WbAccount[]> {
  // mtime 未变时保留同一数组实例：网关每请求都调用，重复读盘既慢又会打断
  // 调用方对 records 的就地更新；外部进程写入后 mtime 变化自动重读
  const file = dataFile('accounts.json')
  let mtimeMs: number
  try {
    mtimeMs = (await stat(file)).mtimeMs
  } catch {
    // 文件不存在 = 首跑/手动清理的合法空态；目录异常同样按空态返回
    records = []
    recordsMtimeMs = -1
    return records
  }
  if (mtimeMs !== recordsMtimeMs) {
    const parsed = await readJson<WbAccount[]>(file)
    if (parsed === undefined) {
      // 存在但读不出（损坏/杀软瞬时锁/双进程 rename 竞争的读取侧）：保留上一份好
      // 数据并禁止静默清空——否则此后任一次持久化都会把空数组写回磁盘抹掉全部凭据。
      // 不更新 recordsMtimeMs：下次调用自动重试读取，恢复后无缝衔接。
      return records
    }
    records = parsed
    recordsMtimeMs = mtimeMs
  }
  return records
}

export function currentAccounts(): WbAccount[] {
  return records
}

export async function persistAccounts(opts?: { allowEmptyOverwrite?: boolean }): Promise<void> {
  const file = dataFile('accounts.json')
  if (records.length === 0 && opts?.allowEmptyOverwrite !== true) {
    // 最后防线：内存账本为空而磁盘仍有账号数据时拒绝写盘（读取降级后的误写会抹掉
    // 全部凭据）。合法清空（UI 删除最后一个账号）由调用方显式传 allowEmptyOverwrite。
    const disk = await readJson<WbAccount[]>(file)
    if (Array.isArray(disk) && disk.length > 0) {
      throw new Error('拒绝写入 accounts.json：内存账本为空而磁盘仍有账号数据（疑似读取降级），已阻止抹除')
    }
  }
  await atomicWriteJson(file, records)
  recordsMtimeMs = -1
}

// ------------------------------------------------------------- config/logs

// 配置文件 mtime 缓存：网关高频路径此前每请求整读+解析 JSON，现降为一次 stat
const configCache = new Map<string, { mtimeMs: number; data: unknown }>()

export async function readConfig<T>(name: string, fallback: T): Promise<T> {
  const file = dataFile(name)
  try {
    const mtimeMs = (await stat(file)).mtimeMs
    const cached = configCache.get(name)
    if (cached && cached.mtimeMs === mtimeMs) return structuredClone(cached.data) as T
    // 文件读不出来（损坏/瞬时 IO 失败）时不缓存降级值——否则瞬时故障会被记住到下次写入为止
    const data = await readJson<T>(file)
    if (data === undefined) return fallback
    configCache.set(name, { mtimeMs, data })
    return structuredClone(data) as T
  } catch {
    return fallback
  }
}

export async function writeConfig(name: string, value: unknown): Promise<void> {
  await atomicWriteJson(dataFile(name), value)
  configCache.delete(name)
}

export async function readList<T>(name: string): Promise<T[]> {
  return (await readJson<T[]>(dataFile(name))) ?? []
}
