/**
 * trace 脱敏与落盘（安全红线 + 可观测性）
 *
 * 隐私红线：token / refresh_token / 虚拟 Key / prompt / messages 绝不入 trace，
 * 任一泄漏即测试失败——不依赖"记得别记"，靠结构化 denylist 强制。
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  clearTraces,
  headerNames,
  loadTracesFromDisk,
  recentTraces,
  REDACTED,
  sanitize,
  sanitizeBodyText,
  setTraceFile,
  trace,
  TRACE_MAX_LINES,
} from './trace.ts'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'wb-trace-'))
  setTraceFile(path.join(dir, 'trace.jsonl'))
  clearTraces()
})

afterEach(async () => {
  // 落盘是异步的：等写盘排空后再删目录（Windows 下否则 ENOTEMPTY）
  await new Promise((resolve) => setTimeout(resolve, 150))
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(dir, { recursive: true, force: true })
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
      if (attempt === 4 || (code !== 'ENOTEMPTY' && code !== 'EBUSY')) throw error
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
})

describe('脱敏红线（任一泄漏即失败）', () => {
  it('结构化字段：键名命中 denylist 一律替换为 [redacted]', () => {
    const out = sanitize({
      accessToken: 'real-at-value',
      refresh_token: 'real-rt-value',
      virtualKey: 'wb-abcdef0123456789abcdef',
      authorization: 'Bearer xyz',
      sessionState: 'ss-abc',
      uid: 'keep-this',
      status: 401,
    }) as Record<string, unknown>
    expect(out['accessToken']).toBe(REDACTED)
    expect(out['refresh_token']).toBe(REDACTED)
    expect(out['virtualKey']).toBe(REDACTED)
    expect(out['authorization']).toBe(REDACTED)
    expect(out['sessionState']).toBe(REDACTED)
    // 非敏感字段必须保留（否则失去可观测性）
    expect(out['uid']).toBe('keep-this')
    expect(out['status']).toBe(401)
  })

  it('prompt / messages / system / content / tools 整个字段丢弃（内容绝不入 trace）', () => {
    const out = sanitize({
      messages: [{ role: 'user', content: '我的密码是 hunter2' }],
      prompt: '敏感提示词',
      system: '系统提示',
      content: '正文',
      tools: [{ name: 'x' }],
      model: 'glm-5.3-flash',
    }) as Record<string, unknown>
    expect(out['messages']).toBeUndefined()
    expect(out['prompt']).toBeUndefined()
    expect(out['system']).toBeUndefined()
    expect(out['content']).toBeUndefined()
    expect(out['tools']).toBeUndefined()
    expect(out['model']).toBe('glm-5.3-flash')
    expect(JSON.stringify(out)).not.toContain('hunter2')
    expect(JSON.stringify(out)).not.toContain('敏感提示词')
  })

  it('body 文本：JSON body 结构化脱敏；非 JSON 按正则抹除凭据形态', () => {
    const jsonBody = JSON.stringify({ code: 401, message: 'invalid_grant', accessToken: 'leak-me' })
    const out1 = sanitizeBodyText(jsonBody)
    expect(out1).toContain('invalid_grant')
    expect(out1).not.toContain('leak-me')

    const htmlBody = '<html>401 Authorization Required Bearer eyJhbGciOiJIUzI1NiJ9.abc</html>'
    const out2 = sanitizeBodyText(htmlBody)
    expect(out2).not.toContain('eyJhbGciOiJIUzI1NiJ9.abc')
    expect(out2).toContain(REDACTED)

    const kvBody = 'error=1 accessToken="should-be-gone" msg=bad'
    const out3 = sanitizeBodyText(kvBody)
    expect(out3).not.toContain('should-be-gone')
  })

  it('虚拟 Key（wb- 前缀）任何形态都被抹除', () => {
    const leaked = sanitizeBodyText('{"virtualKey":"wb-9f57ad9240347cd96a3a3e21a135c1e"}')
    expect(leaked).not.toContain('9f57ad9240347cd96a3a3e21a135c1e')
    const leaked2 = sanitizeBodyText('key is wb-9f57ad9240347cd96a3a3e21a135c1e here')
    expect(leaked2).not.toContain('9f57ad9240347cd96a3a3e21a135c1e')
  })

  it('响应头只保留键名（值一律不落，含 Set-Cookie）', () => {
    const names = headerNames(new Headers({ 'content-type': 'text/html', 'set-cookie': 'sid=abc; HttpOnly', 'x-request-id': 'r1' }))
    expect(names).toEqual(['content-type', 'set-cookie', 'x-request-id'])
    expect(JSON.stringify(names)).not.toContain('sid=abc')
    expect(JSON.stringify(names)).not.toContain('r1')
  })

  it('超长 body 截断', () => {
    const long = sanitizeBodyText('x'.repeat(5000))
    expect(long.length).toBeLessThanOrEqual(501)
  })
})

describe('落盘与恢复（重启不丢）', () => {
  it('trace 事件写入 JSONL 且可从磁盘恢复', async () => {
    trace({ category: 'gateway-401', event: 'upstream-rejected', status: 401, upstreamBody: '401 Authorization Required', account: 'a@x.com' })
    // 落盘是异步的：等待文件出现
    const file = path.join(dir, 'trace.jsonl')
    for (let i = 0; i < 20; i++) {
      if (await readFile(file, 'utf8').catch(() => '')) break
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const content = await readFile(file, 'utf8')
    expect(content).toContain('gateway-401')
    expect(content).toContain('upstream-rejected')

    clearTraces()
    expect(recentTraces()).toHaveLength(0)
    await loadTracesFromDisk()
    expect(recentTraces().some((e) => e.event === 'upstream-rejected')).toBe(true)
  })

  it('内存环有上限，不会无限增长', () => {
    for (let i = 0; i < TRACE_MAX_LINES + 50; i++) trace({ category: 'gateway-request', event: `e${i}` })
    expect(recentTraces().length).toBeLessThanOrEqual(TRACE_MAX_LINES)
  })

  it('落盘路径未注入时静默跳过（不抛错）', async () => {
    setTraceFile('')
    expect(() => trace({ category: 'refresh', event: 'no-disk' })).not.toThrow()
    expect(recentTraces().some((e) => e.event === 'no-disk')).toBe(true)
  })
})
