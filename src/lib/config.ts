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
    expiryScanIntervalMin: env.EXPIRY_SCAN_INTERVAL_MIN ? Number(env.EXPIRY_SCAN_INTERVAL_MIN) : 5,
    timezone: env.TIMEZONE || 'Asia/Shanghai',
  }
  if (env.NOTIFY_WEBHOOK_URL) cfg.notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL
  return cfg
}
