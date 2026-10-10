/**
 * Next.js instrumentation hook：服务启动时运行一次（仅 nodejs runtime）。
 * 用于拉起内嵌的到期回收器 Reaper —— 单副本部署下「到期自动失效」的核心。
 * 需 next.config.mjs 开启 experimental.instrumentationHook（Next 14）。
 */
export async function register(): Promise<void> {
  // 排除 edge/middleware 运行时，只在 Node.js 服务端启动
  if (process.env.NEXT_RUNTIME !== 'nodejs') return

  // dev 热重载会多次执行 register；用 globalThis 标志保证只 start 一次
  const G = globalThis as unknown as { __higressReaperStarted?: boolean }
  if (G.__higressReaperStarted) return
  G.__higressReaperStarted = true

  try {
    // 惰性 import，避免在非 nodejs 环境解析 better-sqlite3 等原生依赖
    const { getDeps } = await import('./lib/deps')
    const deps = getDeps()
    deps.reaper.start(deps.config.expiryScanIntervalMin)
    console.log(`[reaper] started, interval=${deps.config.expiryScanIntervalMin}min`)
  } catch (err) {
    // 启动失败不得让服务崩溃（多为缺 env）；记录后由运维排查
    console.error('[reaper] failed to start', err)
  }
}
