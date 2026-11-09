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
  timezone: string
  /** 日汇总首次回填范围：'auto'=回填上游当前全部可恢复历史；数字 N=只回填最近 N 个闭合日。 */
  usageRollupBackfillDays: 'auto' | number
  /** 上游指标保留期（天），用于计算可恢复边界；未设时 undefined，由 RetentionProbe 探测优先。 */
  metricsSourceRetentionDays: number | undefined
  /** 用户认证模式：gateway=生产，信任网关注入的 X-Employeenum；dev=本地开发模拟工号。 */
  authMode: 'gateway' | 'dev'
  /** dev 模式模拟工号（必填非空）；gateway 模式下恒为空串且配置即报错。 */
  devUserEmpno: string
  /** 统一应用网关要求的 API 统一前缀（如 /myapp1）；缺省 '' = 无前缀（现状行为）。 */
  basePath: string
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
 * 解析并校验 Prometheus 出站超时（毫秒），缺省 30000。必须为正整数：
 * 0/负数/非整数为配置笔误，fail-fast 让其在启动即暴露（风格与 parseScanInterval 一致）。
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
 * 非法值 fail-fast，风格与 parseScanInterval/parseTimeoutMs 一致。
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

/**
 * 解析并校验用户认证模式，缺省 dev（本地友好；生产漏配由部署清单强制 gateway）。
 * 只接受 gateway / dev，非法值 fail-fast，风格与 parseScanInterval 一致。
 */
function parseAuthMode(raw: string | undefined): 'gateway' | 'dev' {
  if (raw === undefined || raw === '') return 'dev'
  if (raw !== 'gateway' && raw !== 'dev') {
    throw new Error(`AUTH_MODE 必须是 gateway 或 dev，收到: ${raw}`)
  }
  return raw
}

/**
 * 解析并校验统一应用网关前缀，缺省 ''（无前缀，本地开发行为不变）。
 * 非空时必须为单段前缀（/^\/[A-Za-z0-9._-]+$/，如 /myapp1），多段/缺斜杠/含空格 fail-fast。
 */
function parseBasePath(raw: string | undefined): string {
  if (raw === undefined || raw === '') return ''
  if (!/^\/[A-Za-z0-9._-]+$/.test(raw)) {
    throw new Error(
      `BASE_PATH 必须是单段路径（如 /myapp1，仅字母/数字与 . _ -），收到: ${raw}`,
    )
  }
  return raw
}

/**
 * 组合校验身份配置：
 *  - dev 模式必须配 DEV_USER_EMPNO（非空），否则无身份可用；
 *  - gateway 模式禁止配置 DEV_USER_EMPNO（非空即报错），防止生产误用模拟身份绕过网关。
 */
function validateAuthCombo(authMode: 'gateway' | 'dev', devUserEmpnoRaw: string | undefined): string {
  const empno = (devUserEmpnoRaw ?? '').trim()
  if (authMode === 'dev') {
    if (!empno) throw new Error('DEV_USER_EMPNO 必须配置（dev 模式需模拟工号；生产请设 AUTH_MODE=gateway）')
    return empno
  }
  if (empno) throw new Error('DEV_USER_EMPNO 仅 dev 模式可用，gateway 模式禁止配置（防生产误用模拟身份）')
  return ''
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const authMode = parseAuthMode(env.AUTH_MODE)
  const devUserEmpno = validateAuthCombo(authMode, env.DEV_USER_EMPNO)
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
    timezone: env.TIMEZONE || 'Asia/Shanghai',
    usageRollupBackfillDays: parseBackfillDays(env.USAGE_ROLLUP_BACKFILL_DAYS),
    metricsSourceRetentionDays: parseRetentionDays(env.METRICS_SOURCE_RETENTION_DAYS),
    authMode,
    devUserEmpno,
    basePath: parseBasePath(env.BASE_PATH),
  }
  if (env.NOTIFY_WEBHOOK_URL) cfg.notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL
  return cfg
}
