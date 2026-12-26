/**
 * Background task loops: check-in window/due gating every minute, travel
 * dispatch/claim, daily keepalive, daily remote signature-rules refresh.
 * Registered inside startServer so every entry (Electron exe, dev tsx,
 * headless node) shares one scheduling definition — the packaged exe
 * previously ran NO loops because registration lived only in the dev entry.
 */
import { checkinCycle, growthCycle, keepaliveDaily, nativeCadenceRefresh, pushLog, quarantineSweep, travelCycle } from './app.ts'
import { autoSyncKiloCatalog, refreshRemoteRules, syncModelCatalog } from './gateway.ts'
import { warmupDeviceToken } from './core/device-token.ts'

function guard(label: string, run: () => Promise<unknown>): void {
  run().catch((error: unknown) => {
    pushLog('error', `后台任务异常：${label}`, { error: error instanceof Error ? error.message : String(error) })
  })
}

export function startBackgroundLoops(): void {
  warmupDeviceToken()
  pushLog('info', '后台循环已注册：签到(1m) / 旅行派发(30m) / 旅行领取(15m) / 成长任务(1h) / 保活(6h) / 隔离自愈(15m) / 原生节奏续期(25m) / 远程规则+模型目录+kilo目录(24h)')
  setInterval(() => guard('签到', () => checkinCycle()), 60_000)
  setInterval(() => guard('旅行派发', () => travelCycle('dispatch')), 30 * 60_000)
  setInterval(() => guard('旅行领取', () => travelCycle('claim')), 15 * 60_000)
  // 成长任务（活跃上报/连登兑换/抽奖）幂等且按天去重， hourly 巡检足够
  setInterval(() => guard('成长任务', () => growthCycle()), 3_600_000)
  setInterval(() => guard('保活', () => keepaliveDaily()), 6 * 3_600_000)
  // 族灭（12153 revoked）隔离自愈兜底：重启后内存 timer 丢失，按账本 refresh_retry_at 到期补探测
  setInterval(() => guard('隔离自愈', () => quarantineSweep()), 15 * 60_000)
  // 原生节奏续期（方案 C）：模仿官方客户端 25 分钟刷新保鲜，前提=wb-desktop 独占刷新权（官方客户端勿登同账号）
  setInterval(() => guard('原生节奏续期', () => nativeCadenceRefresh()), 25 * 60_000)
  // 远程签名规则 + 官方模型目录每日同步（均免费）；未配置 rulesUrl 时规则内部静默跳过
  setInterval(() => guard('远程规则', () => refreshRemoteRules()), 24 * 3_600_000)
  setInterval(() => guard('模型目录', () => syncModelCatalog()), 24 * 3_600_000)
  // kilo 免费池目录每日自动同步（车道关闭——清单无 kilo 条目——时内部跳过，不复活）
  setInterval(() => guard('kilo 目录', () => autoSyncKiloCatalog()), 24 * 3_600_000)
}
