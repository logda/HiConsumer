import { describe, test, expect } from 'vitest'

import { trendToCsv, trendCsvFilename } from '../src/app/components/usageCsv'

describe('trendToCsv', () => {
  test('BOM + 表头 + 数据行，CRLF 行尾', () => {
    const csv = trendToCsv([{ ts: '2026-10-27T00:00:00.000Z', input: 100, output: 50, requests: 10 }])
    expect(csv.charCodeAt(0)).toBe(0xfeff)
    expect(csv.slice(1)).toBe('日期,输入Token,输出Token,调用量\r\n2026-10-27,100,50,10\r\n')
  })

  test('多行按序输出', () => {
    const csv = trendToCsv([
      { ts: '2026-10-26T00:00:00.000Z', input: 1, output: 2, requests: 3 },
      { ts: '2026-10-27T00:00:00.000Z', input: 4, output: 5, requests: 6 },
    ])
    expect(csv.slice(1).split('\r\n')).toEqual(['日期,输入Token,输出Token,调用量', '2026-10-26,1,2,3', '2026-10-27,4,5,6', ''])
  })

  test('空数组 → 仅表头', () => {
    expect(trendToCsv([]).slice(1)).toBe('日期,输入Token,输出Token,调用量\r\n')
  })
})

describe('trendCsvFilename', () => {
  test('用量趋势_{scope}_{window}_{granularity}_{YYYYMMDD}.csv', () => {
    expect(trendCsvFilename('整体', '30d', 'day')).toMatch(/^用量趋势_整体_30d_day_\d{8}\.csv$/)
    expect(trendCsvFilename('SysA', '180d', 'month')).toMatch(/^用量趋势_SysA_180d_month_\d{8}\.csv$/)
  })
})
