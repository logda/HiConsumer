/**
 * 依赖组装单例：config → db → repos → services，供各 API route 复用。
 * 用 globalThis 缓存，避免 Next.js 热重载/多 route 各自 new 出多份 DB 连接与服务。
 * 测试可先设置 env（含 SQLITE_PATH）再调 getDeps()，并用 resetDeps() 清理。
 */
import { loadConfig, type AppConfig } from './config'
import { openDb, type DB } from './db'
import { SystemsRepo } from './db/systems.repo'
import { SystemOwnersRepo } from './db/systemOwners.repo'
import { ApplicationsRepo } from './db/applications.repo'
import { ApplicationItemsRepo } from './db/applicationItems.repo'
import { ConsumersRepo } from './db/consumers.repo'
import { ModelCatalogRepo } from './db/modelCatalog.repo'
import { AuditRepo } from './db/audit.repo'
import { GrantRepo } from './db/grants.repo'
import { DailyUsageRepo } from './db/dailyUsage.repo'
import { RollupJobsRepo } from './db/rollupJobs.repo'
import { SettingsRepo } from './db/settings.repo'
import { SystemRequestsRepo } from './db/systemRequests.repo'
import { HigressConsoleClient } from './higress/consoleClient'
import { PrometheusClient } from './metrics/prometheusClient'
import { MetricsService } from './metrics/metricsService'
import { UsageRollupCollector } from './metrics/usageRollupCollector'
import { UsageRollupScheduler } from './metrics/usageRollupScheduler'
import { createPrometheusRetentionProbe } from './metrics/retentionProbe'
import { ApplicationService } from './services/applicationService'
import { RouteGrantService } from './services/routeGrantService'
import { ConsistencyChecker } from './services/consistencyChecker'
import { UsageQueryService } from './services/usageQueryService'
import { Reaper } from './reaper/reaper'
import { ConsistencyScheduler } from './reaper/consistencyScheduler'

export interface Deps {
  config: AppConfig
  db: DB
  systems: SystemsRepo
  /** 多负责人（v6）：system_owners 表仓储，负责人权威数据源。 */
  systemOwners: SystemOwnersRepo
  applications: ApplicationsRepo
  items: ApplicationItemsRepo
  consumers: ConsumersRepo
  modelCatalog: ModelCatalogRepo
  audit: AuditRepo
  grants: GrantRepo
  console: HigressConsoleClient
  prom: PrometheusClient
  applicationService: ApplicationService
  /** 统一授权同步服务：审批触发、启动补偿、到期扫描、手动重试都调它。 */
  routeGrantService: RouteGrantService
  metricsService: MetricsService
  /** 一致性巡检器（DB 期望态 vs 网关 allow 实际态对账 + 自愈/告警）。 */
  consistencyChecker: ConsistencyChecker
  /** 到期回收器（仅构造，不启动）；由 instrumentation.register() 在服务启动时 start。 */
  reaper: Reaper
  /** 巡检调度器（仅构造，不启动）；同样由 instrumentation.register() start。 */
  consistencyScheduler: ConsistencyScheduler
  /** 日汇总仓储：稳态看板读取的事实源（T+1 物化的 自然日 × consumer × model）。 */
  dailyUsage: DailyUsageRepo
  /** 任务级执行历史仓储（usage_rollup_jobs）：重建记录看板读取的事实源。 */
  rollupJobs: RollupJobsRepo
  /** 平台设置仓储（app_settings）：网关地址等管理端配置。 */
  settings: SettingsRepo
  /** 新建系统申请仓储（system_requests）：用户提交、管理员审批，通过即建档。 */
  systemRequests: SystemRequestsRepo
  /** 日汇总采集器：把 Prometheus 已闭合日 increase() 物化写入 dailyUsage（仅装配，由调度器驱动）。 */
  usageRollupCollector: UsageRollupCollector
  /** 日汇总调度器（仅构造，不启动）；由 instrumentation.register() start，并按 bootstrap_status 分流追赶入口（complete→runReconcile，否则→runBootstrap）。 */
  usageRollupScheduler: UsageRollupScheduler
  /** 看板读取服务：只读日汇总，任何 bootstrap 状态都不触达 Prometheus。 */
  usageQueryService: UsageQueryService
  clock: () => string
}

const G = globalThis as unknown as { __higressPortalDeps?: Deps }

/** 惰性构建（或返回已缓存的）应用依赖单例。 */
export function getDeps(): Deps {
  if (G.__higressPortalDeps) return G.__higressPortalDeps

  const config = loadConfig()
  const db = openDb(config.sqlitePath)
  const clock = () => new Date().toISOString()

  const systems = new SystemsRepo(db)
  const systemOwners = new SystemOwnersRepo(db)
  const applications = new ApplicationsRepo(db)
  const items = new ApplicationItemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const modelCatalog = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)
  const grants = new GrantRepo(db)
  const settings = new SettingsRepo(db)
  const systemRequests = new SystemRequestsRepo(db)

  const console = new HigressConsoleClient({
    baseUrl: config.consoleUrl,
    username: config.consoleAdminUser,
    password: config.consoleAdminPassword,
  })
  const prom = new PrometheusClient({ baseUrl: config.prometheusUrl, timeoutMs: config.promTimeoutMs })

  // 统一同步服务：不依赖其它业务服务，先建以供 applicationService（作为 SyncTriggerPort）与 reaper 注入。
  const routeGrantService = new RouteGrantService({
    grants,
    consumers,
    systems,
    modelCatalog,
    console,
    audit,
    clock,
  })
  const applicationService = new ApplicationService({
    db,
    systems,
    systemOwners,
    systemRequests,
    consumers,
    applications,
    items,
    grants,
    modelCatalog,
    audit,
    sync: routeGrantService,
    clock,
    tz: config.timezone,
  })
  // MetricsService 收窄为影子校验供数（globalSummary）；读写分离后看板只读日汇总，不再经此查 Prometheus。
  const metricsService = new MetricsService({ prom })
  // 巡检器与同步服务共用 grantPresence 口径；只读 repos + 读改网关名单，独立构造。
  const consistencyChecker = new ConsistencyChecker({
    grants,
    consumers,
    systems,
    modelCatalog,
    console,
    audit,
    clock,
  })
  const reaper = new Reaper({ grants, sync: routeGrantService, clock })
  const consistencyScheduler = new ConsistencyScheduler({ checker: consistencyChecker })

  // ---- 用量日汇总子系统（T+1 物化 Prometheus 已闭合日 → SQLite；看板稳态只读日汇总）----
  const dailyUsage = new DailyUsageRepo(db)
  const rollupJobs = new RollupJobsRepo(db)
  // 保留期探测：优先探上游 runtimeinfo（不硬编码 retention，兼容上游后续调整），失败回退配置值。
  const retentionProbe = createPrometheusRetentionProbe(config.prometheusUrl)
  const usageRollupCollector = new UsageRollupCollector({
    prom,
    repo: dailyUsage,
    probe: retentionProbe,
    tz: config.timezone,
    configuredBackfillDays: config.usageRollupBackfillDays,
    configuredRetentionDays: config.metricsSourceRetentionDays,
    now: () => new Date(),
  })
  const usageRollupScheduler = new UsageRollupScheduler({
    collector: usageRollupCollector,
    repo: dailyUsage,
    jobs: rollupJobs,
    tz: config.timezone,
    now: () => new Date(),
    configuredBackfillDays: config.usageRollupBackfillDays,
    live: metricsService, // 影子校验对比端口
    validationWindow: '30d', // 覆盖看板主口径（dashboard 默认 30 天窗口）
  })
  const usageQueryService = new UsageQueryService({
    repo: dailyUsage,
    consumers,
    systems,
    // UsageQueryDeps.now 是 () => Date（与 clock 的 () => string 不同），故独立传入。
    now: () => new Date(),
    tz: config.timezone,
  })

  G.__higressPortalDeps = {
    config,
    db,
    systems,
    systemOwners,
    systemRequests,
    applications,
    items,
    consumers,
    modelCatalog,
    audit,
    grants,
    console,
    prom,
    applicationService,
    routeGrantService,
    metricsService,
    consistencyChecker,
    reaper,
    consistencyScheduler,
    dailyUsage,
    rollupJobs,
    settings,
    usageRollupCollector,
    usageRollupScheduler,
    usageQueryService,
    clock,
  }
  return G.__higressPortalDeps
}

/** 清空缓存单例（仅测试/热重载用）。 */
export function resetDeps(): void {
  delete G.__higressPortalDeps
}
