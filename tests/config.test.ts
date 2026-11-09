import { describe, test, expect } from 'vitest'
import { loadConfig } from '../src/lib/config'

const base = {
  CONSOLE_URL: 'http://x',
  CONSOLE_ADMIN_USER: 'u',
  CONSOLE_ADMIN_PASSWORD: 'p',
  PROMETHEUS_URL: 'http://prom',
  ADMIN_USERNAME: 'a',
  ADMIN_PASSWORD: 'b',
  JWT_SECRET: 's',
  // 身份默认（T1 起）：dev 模式 + 模拟工号；loadConfig 缺省 dev 需要配套 DEV_USER_EMPNO。
  AUTH_MODE: 'dev',
  DEV_USER_EMPNO: 'DEV001',
}

describe('loadConfig', () => {
  test('应用默认值', () => {
    const c = loadConfig(base as any)
    expect(c.expiryScanIntervalMin).toBe(5)
    expect(c.timezone).toBe('Asia/Shanghai')
    expect(c.sqlitePath).toBe('./data/app.sqlite')
  })

  test('覆盖默认值 + notifyWebhookUrl 可选', () => {
    const c = loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '10', TIMEZONE: 'UTC', SQLITE_PATH: '/data/x.sqlite' } as any)
    expect(c.expiryScanIntervalMin).toBe(10)
    expect(c.timezone).toBe('UTC')
    expect(c.sqlitePath).toBe('/data/x.sqlite')
    expect(c.notifyWebhookUrl).toBeUndefined()
  })

  test('缺必填项抛错', () => {
    expect(() => loadConfig({} as any)).toThrow()
  })

  test('EXPIRY_SCAN_INTERVAL_MIN 越界/非整数 → fail-fast（I1）', () => {
    expect(() => loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '60' } as any)).toThrow() // cron */60 非法
    expect(() => loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '0' } as any)).toThrow()
    expect(() => loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '5.5' } as any)).toThrow()
    expect(() => loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: 'abc' } as any)).toThrow()
    // [1,59] 边界内合法
    expect(loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '1' } as any).expiryScanIntervalMin).toBe(1)
    expect(loadConfig({ ...base, EXPIRY_SCAN_INTERVAL_MIN: '59' } as any).expiryScanIntervalMin).toBe(59)
  })

  test('PROM_TIMEOUT_MS 默认 30000 / 正整数通过 / 0、负、非整数 fail-fast', () => {
    expect(loadConfig(base as any).promTimeoutMs).toBe(30000) // 缺省
    expect(loadConfig({ ...base, PROM_TIMEOUT_MS: '120000' } as any).promTimeoutMs).toBe(120000)
    expect(loadConfig({ ...base, PROM_TIMEOUT_MS: '1' } as any).promTimeoutMs).toBe(1)
    expect(() => loadConfig({ ...base, PROM_TIMEOUT_MS: '0' } as any)).toThrow(/PROM_TIMEOUT_MS/)
    expect(() => loadConfig({ ...base, PROM_TIMEOUT_MS: '-1' } as any)).toThrow(/PROM_TIMEOUT_MS/)
    expect(() => loadConfig({ ...base, PROM_TIMEOUT_MS: '3.5' } as any)).toThrow(/PROM_TIMEOUT_MS/)
    expect(() => loadConfig({ ...base, PROM_TIMEOUT_MS: 'abc' } as any)).toThrow(/PROM_TIMEOUT_MS/)
  })

  test('USAGE_ROLLUP_BACKFILL_DAYS 默认 auto', () => {
    expect(loadConfig(base as any).usageRollupBackfillDays).toBe('auto')
  })

  test('USAGE_ROLLUP_BACKFILL_DAYS 接受正整数与 auto', () => {
    expect(loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: '30' } as any).usageRollupBackfillDays).toBe(30)
    expect(loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: 'auto' } as any).usageRollupBackfillDays).toBe('auto')
    expect(loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: '' } as any).usageRollupBackfillDays).toBe('auto')
  })

  test('非法回填天数 fail-fast', () => {
    expect(() => loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: '0' } as any)).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
    expect(() => loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: '-5' } as any)).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
    expect(() => loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: '1.5' } as any)).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
    expect(() => loadConfig({ ...base, USAGE_ROLLUP_BACKFILL_DAYS: 'x' } as any)).toThrow(/USAGE_ROLLUP_BACKFILL_DAYS/)
  })

  test('METRICS_SOURCE_RETENTION_DAYS 未设=undefined, 接受正整数, 非法抛错', () => {
    expect(loadConfig(base as any).metricsSourceRetentionDays).toBeUndefined()
    expect(loadConfig({ ...base, METRICS_SOURCE_RETENTION_DAYS: '45' } as any).metricsSourceRetentionDays).toBe(45)
    expect(() => loadConfig({ ...base, METRICS_SOURCE_RETENTION_DAYS: '0' } as any)).toThrow(/METRICS_SOURCE_RETENTION_DAYS/)
    expect(() => loadConfig({ ...base, METRICS_SOURCE_RETENTION_DAYS: '5.5' } as any)).toThrow(/METRICS_SOURCE_RETENTION_DAYS/)
    expect(() => loadConfig({ ...base, METRICS_SOURCE_RETENTION_DAYS: 'abc' } as any)).toThrow(/METRICS_SOURCE_RETENTION_DAYS/)
  })

  test('AUTH_MODE 非法值 → 启动报错', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'sso' } as any)).toThrow(/AUTH_MODE/)
  })

  test('dev 模式缺 DEV_USER_EMPNO → 报错', () => {
    expect(() => loadConfig({ ...base, DEV_USER_EMPNO: '' } as any)).toThrow(/DEV_USER_EMPNO/)
    expect(() => loadConfig({ ...base, DEV_USER_EMPNO: undefined } as any)).toThrow(/DEV_USER_EMPNO/)
  })

  test('gateway 模式配置 DEV_USER_EMPNO → 报错（防生产误用模拟身份）', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'gateway', DEV_USER_EMPNO: 'X' } as any)).toThrow(/DEV_USER_EMPNO/)
  })

  test('BASE_PATH 非法（缺前导斜杠/多段/含空格）→ 报错', () => {
    expect(() => loadConfig({ ...base, BASE_PATH: 'myapp1' } as any)).toThrow(/BASE_PATH/)
    expect(() => loadConfig({ ...base, BASE_PATH: '/a/b' } as any)).toThrow(/BASE_PATH/)
    expect(() => loadConfig({ ...base, BASE_PATH: '/app 1' } as any)).toThrow(/BASE_PATH/)
  })

  test('合法 gateway 配置 → authMode=gateway、basePath 生效；缺省 dev + 空 basePath', () => {
    // base 自带 dev 身份，切 gateway 时必须显式清掉 DEV_USER_EMPNO（否则命中组合校验）。
    const gw = loadConfig({ ...base, AUTH_MODE: 'gateway', DEV_USER_EMPNO: undefined, BASE_PATH: '/myapp1' } as any)
    expect(gw.authMode).toBe('gateway')
    expect(gw.basePath).toBe('/myapp1')
    expect(gw.devUserEmpno).toBe('')
    const dev = loadConfig(base as any)
    expect(dev.authMode).toBe('dev')
    expect(dev.devUserEmpno).toBe('DEV001')
    expect(dev.basePath).toBe('')
  })
})
