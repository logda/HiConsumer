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
}

describe('loadConfig', () => {
  test('应用默认值', () => {
    const c = loadConfig(base as any)
    expect(c.expiryScanIntervalMin).toBe(5)
    expect(c.metricsCacheTtlSec).toBe(60)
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

  test('METRICS_CACHE_TTL_SEC 默认 60 / 显式 0 / 非法抛错', () => {
    expect(loadConfig(base as any).metricsCacheTtlSec).toBe(60) // 缺省
    expect(loadConfig({ ...base, METRICS_CACHE_TTL_SEC: '0' } as any).metricsCacheTtlSec).toBe(0) // 0=关缓存直通
    expect(loadConfig({ ...base, METRICS_CACHE_TTL_SEC: '120' } as any).metricsCacheTtlSec).toBe(120)
    expect(() => loadConfig({ ...base, METRICS_CACHE_TTL_SEC: '-1' } as any)).toThrow() // 负数非法
    expect(() => loadConfig({ ...base, METRICS_CACHE_TTL_SEC: '5.5' } as any)).toThrow() // 非整数非法
    expect(() => loadConfig({ ...base, METRICS_CACHE_TTL_SEC: 'abc' } as any)).toThrow()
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
})
