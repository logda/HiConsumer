export interface AppConfig {
  sqlitePath: string
  consoleUrl: string
  consoleAdminUser: string
  consoleAdminPassword: string
  prometheusUrl: string
  /** Prometheus 出站查询超时（毫秒），默认 30000；慢环境可调大（如 120000）。 */
  promTimeoutMs: number
  adminUsername: string
  adminPassword: string
  jwtSecret: string
  expiryScanIntervalMin: number
  /** 用量查询进程内缓存 TTL（秒）；0 表示关闭缓存直通 Prometheus。 */
  metricsCacheTtlSec: number
  timezone: string
  /** 日汇总首次回填范围：'auto'=回填上游当前全部可恢复历史；数字 N=只回填最近 N 个闭合日。 */
  usageRollupBackfillDays: 'auto' | number
  /** 上游指标保留期（天），用于计算可恢复边界；未设时 undefined，由 RetentionProbe 探测优先。 */
  metricsSourceRetentionDays: number | undefined
  notifyWebhookUrl?: string
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key]
  if (!v) throw new Error(`Missing required env var: ${key}`)
  return v
}

/**
 * 解析并校验到期扫描间隔（分钟），缺省 5。必须为 [1,59] 的整数：
 * Reaper 用 `*\/N * * * *` cron 表达式，N 超出 [1,59]（如 0 或 60）会被 node-cron 拒绝抛错，
 * 导致「短期到期自动失效」整链在启动时静默死亡（I1）。fail-fast 让配置笔误在启动即暴露，
 * 进而被 readiness 探针（/api/models 走 loadConfig）捕获为 Pod 不就绪。
 */
function parseScanInterval(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 5
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1 || n > 59) {
    throw new Error(`EXPIRY_SCAN_INTERVAL_MIN 必须是 [1,59] 的整数，收到: ${raw}`)
  }
  return n
}

/**
 * 解析并校验用量查询缓存 TTL（秒），缺省 60。必须为非负整数：
 * 0 表示关闭缓存（直通 Prometheus），负数/非整数为配置笔误，fail-fast 让其在启动即暴露
 * （被 readiness 探针 /api/models 走 loadConfig 捕获为 Pod 不就绪），风格与 parseScanInterval 一致。
 */
function parseTtl(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 60
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`METRICS_CACHE_TTL_SEC 必须是非负整数，收到: ${raw}`)
  }
  return n
}

/**
 * 解析并校验 Prometheus 出站超时（毫秒），缺省 30000。必须为正整数：
 * 0/负数/非整数为配置笔误，fail-fast 让其在启动即暴露（风格与 parseTtl 一致）。
 */
function parseTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw === '') return 30_000
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`PROM_TIMEOUT_MS 必须是正整数，收到: ${raw}`)
  }
  return n
}

/**
 * 解析并校验日汇总回填范围，缺省 'auto'。
 * 'auto' 表示回填上游当前可恢复的全部历史；否则须为正整数 N（只回填最近 N 个闭合日）。
 * 非法值 fail-fast，风格与 parseScanInterval/parseTtl 一致。
 */
function parseBackfillDays(raw: string | undefined): 'auto' | number {
  if (raw === undefined || raw === '' || raw === 'auto') return 'auto'
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`USAGE_ROLLUP_BACKFILL_DAYS 必须是 auto 或正整数，收到: ${raw}`)
  }
  return n
}

/**
 * 解析并校验上游指标保留期（天），缺省 undefined（未设时由 RetentionProbe 探测，探测失败回退到该配置值）。
 * 设置时须为正整数，非法值 fail-fast。
 */
function parseRetentionDays(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`METRICS_SOURCE_RETENTION_DAYS 必须是正整数，收到: ${raw}`)
  }
  return n
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cfg: AppConfig = {
    sqlitePath: env.SQLITE_PATH || './data/app.sqlite',
    consoleUrl: required(env, 'CONSOLE_URL'),
    consoleAdminUser: required(env, 'CONSOLE_ADMIN_USER'),
    consoleAdminPassword: required(env, 'CONSOLE_ADMIN_PASSWORD'),
    prometheusUrl: required(env, 'PROMETHEUS_URL'),
    promTimeoutMs: parseTimeoutMs(env.PROM_TIMEOUT_MS),
    adminUsername: required(env, 'ADMIN_USERNAME'),
    adminPassword: required(env, 'ADMIN_PASSWORD'),
    jwtSecret: required(env, 'JWT_SECRET'),
    expiryScanIntervalMin: parseScanInterval(env.EXPIRY_SCAN_INTERVAL_MIN),
    metricsCacheTtlSec: parseTtl(env.METRICS_CACHE_TTL_SEC),
    timezone: env.TIMEZONE || 'Asia/Shanghai',
    usageRollupBackfillDays: parseBackfillDays(env.USAGE_ROLLUP_BACKFILL_DAYS),
    metricsSourceRetentionDays: parseRetentionDays(env.METRICS_SOURCE_RETENTION_DAYS),
  }
  if (env.NOTIFY_WEBHOOK_URL) cfg.notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL
  return cfg
}
