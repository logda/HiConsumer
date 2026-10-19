export interface AppConfig {
  sqlitePath: string
  consoleUrl: string
  consoleAdminUser: string
  consoleAdminPassword: string
  prometheusUrl: string
  adminUsername: string
  adminPassword: string
  jwtSecret: string
  expiryScanIntervalMin: number
  /** 用量查询进程内缓存 TTL（秒）；0 表示关闭缓存直通 Prometheus。 */
  metricsCacheTtlSec: number
  timezone: string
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cfg: AppConfig = {
    sqlitePath: env.SQLITE_PATH || './data/app.sqlite',
    consoleUrl: required(env, 'CONSOLE_URL'),
    consoleAdminUser: required(env, 'CONSOLE_ADMIN_USER'),
    consoleAdminPassword: required(env, 'CONSOLE_ADMIN_PASSWORD'),
    prometheusUrl: required(env, 'PROMETHEUS_URL'),
    adminUsername: required(env, 'ADMIN_USERNAME'),
    adminPassword: required(env, 'ADMIN_PASSWORD'),
    jwtSecret: required(env, 'JWT_SECRET'),
    expiryScanIntervalMin: parseScanInterval(env.EXPIRY_SCAN_INTERVAL_MIN),
    metricsCacheTtlSec: parseTtl(env.METRICS_CACHE_TTL_SEC),
    timezone: env.TIMEZONE || 'Asia/Shanghai',
  }
  if (env.NOTIFY_WEBHOOK_URL) cfg.notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL
  return cfg
}
