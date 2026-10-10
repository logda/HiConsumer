/**
 * 依赖组装单例：config → db → repos → services，供各 API route 复用。
 * 用 globalThis 缓存，避免 Next.js 热重载/多 route 各自 new 出多份 DB 连接与服务。
 * 测试可先设置 env（含 SQLITE_PATH）再调 getDeps()，并用 resetDeps() 清理。
 */
import { loadConfig, type AppConfig } from './config'
import { openDb, type DB } from './db'
import { ApplicationsRepo } from './db/applications.repo'
import { ConsumersRepo } from './db/consumers.repo'
import { ModelCatalogRepo } from './db/modelCatalog.repo'
import { AuditRepo } from './db/audit.repo'
import { HigressConsoleClient } from './higress/consoleClient'
import { PrometheusClient } from './metrics/prometheusClient'
import { MetricsService } from './metrics/metricsService'
import { ConsumerService } from './services/consumerService'
import { ApplicationService } from './services/applicationService'
import { Reaper } from './reaper/reaper'
import { generateApplyCode } from './code'

export interface Deps {
  config: AppConfig
  db: DB
  applications: ApplicationsRepo
  consumers: ConsumersRepo
  modelCatalog: ModelCatalogRepo
  audit: AuditRepo
  console: HigressConsoleClient
  prom: PrometheusClient
  consumerService: ConsumerService
  applicationService: ApplicationService
  metricsService: MetricsService
  /** 到期回收器（仅构造，不启动）；由 instrumentation.register() 在服务启动时 start。 */
  reaper: Reaper
  clock: () => string
}

const G = globalThis as unknown as { __higressPortalDeps?: Deps }

/** 惰性构建（或返回已缓存的）应用依赖单例。 */
export function getDeps(): Deps {
  if (G.__higressPortalDeps) return G.__higressPortalDeps

  const config = loadConfig()
  const db = openDb(config.sqlitePath)
  const clock = () => new Date().toISOString()

  const applications = new ApplicationsRepo(db)
  const consumers = new ConsumersRepo(db)
  const modelCatalog = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)

  const console = new HigressConsoleClient({
    baseUrl: config.consoleUrl,
    username: config.consoleAdminUser,
    password: config.consoleAdminPassword,
  })
  const prom = new PrometheusClient({ baseUrl: config.prometheusUrl })

  const consumerService = new ConsumerService({ consumers, audit, console, clock, tz: config.timezone })
  const applicationService = new ApplicationService({
    applications,
    consumers,
    consumerService,
    audit,
    clock,
    codeGen: generateApplyCode,
    tz: config.timezone,
  })
  const metricsService = new MetricsService({ prom, consumers, applications })
  const reaper = new Reaper({ consumers, consumerService, clock })

  G.__higressPortalDeps = {
    config,
    db,
    applications,
    consumers,
    modelCatalog,
    audit,
    console,
    prom,
    consumerService,
    applicationService,
    metricsService,
    reaper,
    clock,
  }
  return G.__higressPortalDeps
}

/** 清空缓存单例（仅测试/热重载用）。 */
export function resetDeps(): void {
  delete G.__higressPortalDeps
}
