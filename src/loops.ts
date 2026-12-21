/**
 * Background task loops: check-in window/due gating every minute, travel
 * dispatch/claim, daily keepalive, daily remote signature-rules refresh.
 * Registered inside startServer so every entry (Electron exe, dev tsx,
 * headless node) shares one scheduling definition — the packaged exe
 * previously ran NO loops because registration lived only in the dev entry.
 */
import { checkinCycle, growthCycle, keepaliveDaily, pushLog, travelCycle } from './app.ts'
import { autoSyncKiloCatalog, refreshRemoteRules, syncModelCatalog } from './gateway.ts'

function guard(label: string, run: () => Promise<unknown>): void {
  run().catch((error: unknown) => {
    pushLog('error', `后台任务异常：${label}`, { error: error instanceof Error ? error.message : String(error) })
  })
}

export function startBackgroundLoops(): void {
  pushLog('info', '后台循环已注册：签到(1m) / 旅行派发(30m) / 旅行领取(15m) / 成长任务(1h) / 保活(6h) / 远程规则+模型目录+kilo目录(24h)')
  setInterval(() => guard('签到', () => checkinCycle()), 60_000)
  setInterval(() => guard('旅行派发', () => travelCycle('dispatch')), 30 * 60_000)
  setInterval(() => guard('旅行领取', () => travelCycle('claim')), 15 * 60_000)
  // 成长任务（活跃上报/连登兑换/抽奖）幂等且按天去重， hourly 巡检足够
  setInterval(() => guard('成长任务', () => growthCycle()), 3_600_000)
  setInterval(() => guard('保活', () => keepaliveDaily()), 6 * 3_600_000)
  // 远程签名规则 + 官方模型目录每日同步（均免费）；未配置 rulesUrl 时规则内部静默跳过
  setInterval(() => guard('远程规则', () => refreshRemoteRules()), 24 * 3_600_000)
  setInterval(() => guard('模型目录', () => syncModelCatalog()), 24 * 3_600_000)
  // kilo 免费池目录每日自动同步（车道关闭——清单无 kilo 条目——时内部跳过，不复活）
  setInterval(() => guard('kilo 目录', () => autoSyncKiloCatalog()), 24 * 3_600_000)
}
