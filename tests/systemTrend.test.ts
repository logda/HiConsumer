import { describe, test, expect } from 'vitest'
import { pivotSystemTrend, type SystemTrendSeries } from '../src/app/components/usage'

// 两个系统、错位日期：SysA 有 10-26/10-27 两点，SysB 仅 10-27 一点。
const SYSTEMS: SystemTrendSeries[] = [
  {
    systemId: 10,
    name: 'SysA',
    series: [
      { ts: '2026-10-26T00:00:00.000Z', input: 100, output: 20, requests: 3 },
      { ts: '2026-10-27T00:00:00.000Z', input: 10, output: 5, requests: 1 },
    ],
  },
  {
    systemId: 20,
    name: 'SysB',
    series: [{ ts: '2026-10-27T00:00:00.000Z', input: 500, output: 0, requests: 7 }],
  },
]

describe('pivotSystemTrend（各系统趋势行透视）', () => {
  test('metric=token：按 ts 合并各系统 input+output 为单 data 数组，lines 按序输出', () => {
    const { rows, lines } = pivotSystemTrend(SYSTEMS, 'token')
    expect(lines).toEqual([
      { key: 's10', name: 'SysA' },
      { key: 's20', name: 'SysB' },
    ])
    expect(rows).toEqual([
      { label: '10-26 00:00', s10: 120 },
      { label: '10-27 00:00', s10: 15, s20: 500 },
    ])
  })

  test('metric=requests：取请求数而非 token', () => {
    const { rows } = pivotSystemTrend(SYSTEMS, 'requests')
    expect(rows).toEqual([
      { label: '10-26 00:00', s10: 3 },
      { label: '10-27 00:00', s10: 1, s20: 7 },
    ])
  })

  test('同名不同系统：键仍唯一（s<id>），图例名追加 #id 消歧', () => {
    const dup: SystemTrendSeries[] = [
      { systemId: 1, name: '同', series: [{ ts: '2026-10-27T00:00:00.000Z', input: 1, output: 0, requests: 0 }] },
      { systemId: 2, name: '同', series: [{ ts: '2026-10-27T00:00:00.000Z', input: 2, output: 0, requests: 0 }] },
    ]
    const { rows, lines } = pivotSystemTrend(dup, 'token')
    expect(lines).toEqual([
      { key: 's1', name: '同' },
      { key: 's2', name: '同 #2' },
    ])
    expect(rows).toEqual([{ label: '10-27 00:00', s1: 1, s2: 2 }])
  })

  test('空输入 → 空 rows/lines', () => {
    expect(pivotSystemTrend([], 'token')).toEqual({ rows: [], lines: [] })
  })
})
