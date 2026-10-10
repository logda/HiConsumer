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
    timezone: env.TIMEZONE || 'Asia/Shanghai',
  }
  if (env.NOTIFY_WEBHOOK_URL) cfg.notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL
  return cfg
}
