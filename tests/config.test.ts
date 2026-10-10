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
})
