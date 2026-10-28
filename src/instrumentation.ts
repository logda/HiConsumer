/**
 * Next.js instrumentation hook：服务启动时运行一次（仅 nodejs runtime）。
 * 拉起三个内嵌定时任务 —— 单副本部署下的后台能力核心：
 *  - Reaper：到期自动失效（间隔由 EXPIRY_SCAN_INTERVAL_MIN 配置）；
 *  - ConsistencyScheduler：DB 期望态 vs 网关 allow 实际态一致性巡检（默认 10min）；
 *  - UsageRollupScheduler：用量日汇总 T+1 物化（每日结算 + 每小时补缺 + 启动追赶回填）。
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

    // 启动补偿：排空上次进程遗留的待办（version>synced_version / sync_state!=synced）与失败重试。
    // fire-and-forget，独立 catch 防止未处理的 promise rejection 拖垮启动。
    void deps.routeGrantService
      .processAll('system-boot')
      .catch((err) => console.error('[boot-sync] failed', err))

    deps.reaper.start(deps.config.expiryScanIntervalMin)
    console.log(`[reaper] started, interval=${deps.config.expiryScanIntervalMin}min`)

    // 一致性巡检独立调度（缺省 */10min）：内层 try 隔离，避免与 Reaper 互相牵连启动失败
    // （例如巡检间隔配置非法时，到期回收仍须正常工作）。
    try {
      const { CONSISTENCY_CHECK_INTERVAL_MIN } = await import('./lib/reaper/consistencyScheduler')
      deps.consistencyScheduler.start()
      console.log(`[consistency] started, interval=${CONSISTENCY_CHECK_INTERVAL_MIN}min`)
    } catch (err) {
      console.error('[consistency] failed to start', err)
    }

    // 用量日汇总调度独立启动：注册结算/重试两个 cron，并按当前状态选择追赶入口。
    // 内层 try 隔离——调度器构造/start 失败不得牵连 Reaper 与巡检；后台任务的 rejection
    // 由 .catch 兜住（runBootstrap/runReconcile 内部亦各自隔离），绝不让 unhandledRejection 拖垮单副本进程。
    //
    // 入口按状态分流（spec §9.2 启动追赶 / §12.1.4 complete 须黏住）：
    //  - 已 complete（稳态归档）→ runReconcile：只补缺口 + 重算近 7 闭合日，绝不重写 bootstrap_status，
    //    看板持续只读 SQLite；即便保留期解析失败，reconcile 也只落 last_error 不降级（不退回实时长周期 PromQL）。
    //  - 未完成（pending/running/blocked，含首次上线与崩溃续跑）→ runBootstrap：全量回填 + 影子校验 + 门控切换。
    try {
      deps.usageRollupScheduler.start()
      const catchUp =
        deps.usageRollupScheduler.status().bootstrap_status === 'complete'
          ? deps.usageRollupScheduler.runReconcile()
          : deps.usageRollupScheduler.runBootstrap()
      // 文案与调度器内部 catch（'[usage-rollup] bootstrap failed'）区分：此处是逃逸到启动钩子的 rejection。
      void catchUp.catch((err) => console.error('[usage-rollup] startup catch-up escaped rejection', err))
      console.log('[usage-rollup] started')
    } catch (err) {
      console.error('[usage-rollup] failed to start', err)
    }
  } catch (err) {
    // 启动失败不得让服务崩溃（多为缺 env）；记录后由运维排查
    console.error('[reaper] failed to start', err)
  }
}
