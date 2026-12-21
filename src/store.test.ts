/**
 * 账本守卫（审查 P1）：accounts.json 读失败不得静默清空内存账本，
 * 空账本覆盖非空磁盘必须被拒绝——任一次持久化都不该抹掉全部凭据。
 */
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const savedEnv = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }
let home: string

async function importStore() {
  vi.resetModules()
  return await import('./store.ts')
}

beforeEach(async () => {
  const testRoot = path.join(process.env['LOCALAPPDATA'] ?? os.tmpdir(), 'wb-desktop-tests')
  await mkdir(testRoot, { recursive: true })
  home = await mkdtemp(path.join(testRoot, 'wb-store-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
})

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

const acct = (id: string) => ({ id, email: `${id}@x.com`, nickname: id, variant: 'cn' })
const accountsFile = () => path.join(home, '.wb-hub', 'accounts.json')

describe('账本守卫（P1）', () => {
  it('文件不存在（首跑）→ 合法空账本', async () => {
    const store = await importStore()
    expect(await store.loadAccounts()).toEqual([])
  })

  it('存在但读不出（损坏/AV/双进程竞争）→ 保留上一份好数据，不静默清空', async () => {
    const store = await importStore()
    await mkdir(path.dirname(accountsFile()), { recursive: true })
    await writeFile(accountsFile(), JSON.stringify([acct('a1'), acct('a2')]))
    expect((await store.loadAccounts()).map((a) => a.id)).toEqual(['a1', 'a2'])
    // 外部写入变坏（AV 瞬时锁/写坏/双进程 rename 竞争的读取侧表现）；显式推移 mtime
    // 避免同毫秒写入让读取方误判「未变化」而跳过重读（Windows mtime 粒度坑）
    await writeFile(accountsFile(), '{broken')
    const later = new Date(Date.now() + 3000)
    await utimes(accountsFile(), later, later)
    expect((await store.loadAccounts()).map((a) => a.id)).toEqual(['a1', 'a2'])
    // 恢复后自动重新加载
    await writeFile(accountsFile(), JSON.stringify([acct('a3')]))
    const newer = new Date(Date.now() + 6000)
    await utimes(accountsFile(), newer, newer)
    expect((await store.loadAccounts()).map((a) => a.id)).toEqual(['a3'])
  })

  it('persistAccounts：内存空 + 磁盘有数据 → 抛错拒写，磁盘原样', async () => {
    const store = await importStore()
    await mkdir(path.dirname(accountsFile()), { recursive: true })
    await writeFile(accountsFile(), JSON.stringify([acct('a1'), acct('a2')]))
    // 全新模块内存账本为空（模拟读取降级后的状态）
    await expect(store.persistAccounts()).rejects.toThrow(/拒绝写入/)
    const disk = JSON.parse(await readFile(accountsFile(), 'utf8')) as unknown[]
    expect(disk).toHaveLength(2)
  })

  it('persistAccounts：allowEmptyOverwrite 允许合法清空（删除最后一个账号）', async () => {
    const store = await importStore()
    await mkdir(path.dirname(accountsFile()), { recursive: true })
    await writeFile(accountsFile(), JSON.stringify([acct('a1')]))
    await expect(store.persistAccounts({ allowEmptyOverwrite: true })).resolves.toBeUndefined()
    expect(JSON.parse(await readFile(accountsFile(), 'utf8'))).toEqual([])
  })

  it('persistAccounts：正常非空写入不受守卫影响', async () => {
    const store = await importStore()
    await mkdir(path.dirname(accountsFile()), { recursive: true })
    await writeFile(accountsFile(), JSON.stringify([acct('a1')]))
    ;(await store.loadAccounts()).push(acct('b2') as never)
    await store.persistAccounts()
    const disk = JSON.parse(await readFile(accountsFile(), 'utf8')) as { id: string }[]
    expect(disk.map((a) => a.id)).toEqual(['a1', 'b2'])
  })
})
