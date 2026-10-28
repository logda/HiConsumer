import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildConsumerExpr,
  buildGlobalExpr,
  monthBuckets,
  MetricsService,
  M_INPUT,
  M_OUTPUT,
  M_COUNT,
} from '../src/lib/metrics/metricsService'

const fx = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'))

describe('metricsService 纯函数', () => {
  test('buildConsumerExpr 生成 increase + by 分组', () => {
    expect(buildConsumerExpr('route_upstream_model_consumer_metric_input_token', 'agent-x', '30d')).toBe(
      'sum(increase(route_upstream_model_consumer_metric_input_token{ai_consumer="agent-x"}[30d]))',
    )
    expect(buildConsumerExpr('m', 'agent-x', '7d', 'ai_model')).toBe(
      'sum by (ai_model) (increase(m{ai_consumer="agent-x"}[7d]))',
    )
  })

  test('monthBuckets 按自然月求和', () => {
    const out = monthBuckets([
      { ts: '2026-09-30T00:00:00Z', value: 5 },
      { ts: '2026-10-01T00:00:00Z', value: 2 },
      { ts: '2026-10-15T00:00:00Z', value: 3 },
    ])
    expect(out).toEqual([
      { month: '2026-09', total: 5 },
      { month: '2026-10', total: 5 },
    ])
  })

  test('buildConsumerExpr 归一化 UI 窗口词 month → 30d', () => {
    expect(buildConsumerExpr('m', 'agent-x', 'month')).toBe('sum(increase(m{ai_consumer="agent-x"}[30d]))')
  })

  test('buildConsumerExpr 非法窗口招错', () => {
    expect(() => buildConsumerExpr('m', 'agent-x', 'bogus')).toThrow(/invalid promql window/)
  })

  test('buildConsumerExpr 超大窗口(>366d)抛错, 边界内合法（M6）', () => {
    expect(() => buildConsumerExpr('m', 'agent-x', '99999d')).toThrow(/too large/)
    expect(() => buildConsumerExpr('m', 'agent-x', '367d')).toThrow(/too large/)
    expect(buildConsumerExpr('m', 'agent-x', '366d')).toContain('[366d]')
  })

  test('buildConsumerExpr 转义 consumerName 中的引号防注入', () => {
    expect(buildConsumerExpr('m', 'a"} or up or x{b="', '7d')).toBe(
      'sum(increase(m{ai_consumer="a\\"} or up or x{b=\\""}[7d]))',
    )
  })

  test('buildGlobalExpr 生成不带 ai_consumer 过滤的全体聚合表达式', () => {
    expect(buildGlobalExpr(M_INPUT, '30d')).toBe(
      'sum(increase(route_upstream_model_consumer_metric_input_token[30d]))',
    )
    expect(buildGlobalExpr('m', '7d', 'ai_model')).toBe('sum by (ai_model) (increase(m[7d]))')
    // UI 窗口词归一化 + 非法窗口抛错，与 consumer 表达式一致
    expect(buildGlobalExpr('m', 'month')).toBe('sum(increase(m[30d]))')
    expect(() => buildGlobalExpr('m', 'bogus')).toThrow(/invalid promql window/)
  })
})

/** 按 promql 中出现的指标名回放对应 fixture 的假 prom。 */
function fakeProm(byMetric: Record<string, unknown>) {
  const calls: string[] = []
  return {
    calls,
    query: async (promql: string) => {
      calls.push(promql)
      for (const [metric, data] of Object.entries(byMetric)) {
        if (promql.includes(metric)) return data
      }
      return { resultType: 'vector', result: [] }
    },
    queryRange: async (promql: string) => {
      calls.push(promql)
      for (const [metric, data] of Object.entries(byMetric)) {
        if (promql.includes(metric)) return data
      }
      return { resultType: 'matrix', result: [] }
    },
  }
}

const scalar = (v: string) => ({ resultType: 'vector', result: [{ metric: {}, value: [1790812800, v] }] })

describe('MetricsService', () => {
  test('consumerSummary 解析 5 指标标量并计算均值', async () => {
    const prom = fakeProm({
      [M_INPUT]: scalar('100'),
      [M_OUTPUT]: scalar('50'),
      [M_COUNT]: scalar('10'),
      route_upstream_model_consumer_metric_llm_service_duration: scalar('2000'),
      route_upstream_model_consumer_metric_llm_first_token_duration: scalar('500'),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const s = await svc.consumerSummary('agent-x', '30d')
    expect(s).toEqual({ inputToken: 100, outputToken: 50, requests: 10, avgFirstTokenMs: 50, avgServiceMs: 200 })
  })

  test('consumerSummary 请求数为 0 时均值为 null', async () => {
    const prom = fakeProm({ [M_COUNT]: scalar('0') })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const s = await svc.consumerSummary('agent-x', '30d')
    expect(s.avgServiceMs).toBeNull()
    expect(s.avgFirstTokenMs).toBeNull()
  })

  test('consumerByModel 合并 input/output/requests 按 ai_model', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-by-model.json').data,
      [M_OUTPUT]: { resultType: 'vector', result: [{ metric: { ai_model: 'gpt-4' }, value: [1790812800, '30'] }] },
      [M_COUNT]: { resultType: 'vector', result: [{ metric: { ai_model: 'gpt-4' }, value: [1790812800, '8'] }] },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const rows = await svc.consumerByModel('agent-x', '30d')
    expect(rows).toEqual([
      { model: 'gpt-4', input: 100, output: 30, requests: 8 },
      { model: 'gpt-3.5', input: 40, output: 0, requests: 0 },
    ])
  })

  test('consumerByModel 空结果 → []', async () => {
    const prom = fakeProm({})
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    expect(await svc.consumerByModel('agent-x', '30d')).toEqual([])
  })

  test('consumerTimeseries 合并 input/output/requests 序列并把桶结束回标为桶起点', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-matrix.json').data,
      [M_OUTPUT]: { resultType: 'matrix', result: [{ metric: {}, values: [[1790812800, '3']] }] },
      [M_COUNT]: { resultType: 'matrix', result: [{ metric: {}, values: [[1790726400, '2'], [1790812800, '4']] }] },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const rows = await svc.consumerTimeseries('agent-x', 'day', '1790726400', '1790812800')
    // 原始 Prom 采样点(桶结束): 1790726400=2026-09-30T00Z, 1790812800=2026-10-01T00Z
    // step=1d → 回标桶起点: 09-29T00Z, 09-30T00Z（避免 10-01 点被误归入自然月 2026-10）
    expect(rows).toEqual([
      { ts: '2026-09-29T00:00:00.000Z', input: 5, output: 0, requests: 2 },
      { ts: '2026-09-30T00:00:00.000Z', input: 7, output: 3, requests: 4 },
    ])
    // 自然月视图 = timeseries(day) 后 monthBuckets：两点桶起点均在 2026-09
    expect(monthBuckets(rows.map((r) => ({ ts: r.ts, value: r.input })))).toEqual([
      { month: '2026-09', total: 12 },
    ])
  })

  test('overviewByBusinessSystemRequests 按 ai_consumer 聚合 M_COUNT 后映射到系统', async () => {
    const prom = fakeProm({ [M_COUNT]: { resultType: 'vector', result: [
      { metric: { ai_consumer: 'agent-a' }, value: [1790812800, '30'] },
      { metric: { ai_consumer: 'agent-b' }, value: [1790812800, '70'] },
    ] } })
    const consumers = {
      getByConsumerName: (name: string) =>
        name === 'agent-a' ? { system_id: 1 } : name === 'agent-b' ? { system_id: 2 } : undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 1 ? { id: 1, name: 'CRM' } : id === 2 ? { id: 2, name: 'ERP' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const svc = new MetricsService({ prom: prom as any, consumers, systems })
    // agent-a(sys1 CRM)=30, agent-b(sys2 ERP)=70 → 降序
    expect(await svc.overviewByBusinessSystemRequests('30d')).toEqual([
      { businessSystem: 'ERP', total: 70, system_id: 2 },
      { businessSystem: 'CRM', total: 30, system_id: 1 },
    ])
  })

  test('overviewByBusinessSystemRequests 未知 consumer 归入 未知', async () => {
    const prom = fakeProm({ [M_COUNT]: { resultType: 'vector', result: [
      { metric: { ai_consumer: 'probe' }, value: [1790812800, '9'] },
    ] } })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: { getByConsumerName: () => undefined } as any, systems: {} as any })
    expect(await svc.overviewByBusinessSystemRequests('30d')).toEqual([
      { businessSystem: '未知', total: 9, system_id: null },
    ])
  })

  test('overviewByBusinessSystem 经 consumers→systems 按系统 ID 聚合，用系统名展示', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-by-consumer.json').data,
      [M_OUTPUT]: { resultType: 'vector', result: [] },
    })
    const consumers = {
      getByConsumerName: (name: string) =>
        name === 'agent-a' ? { system_id: 1 } : name === 'agent-b' ? { system_id: 2 } : undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 1 ? { id: 1, name: 'CRM' } : id === 2 ? { id: 2, name: 'ERP' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const svc = new MetricsService({ prom: prom as any, consumers, systems })
    const rows = await svc.overviewByBusinessSystem('30d')
    // agent-a(sys1 CRM)=100, agent-b(sys2 ERP)=50 → 按总量降序
    expect(rows).toEqual([
      { businessSystem: 'CRM', total: 100, system_id: 1 },
      { businessSystem: 'ERP', total: 50, system_id: 2 },
    ])
  })

  test('overviewByBusinessSystem 同名不同系统按 ID 分开统计（不因名称合并）', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-by-consumer.json').data,
      [M_OUTPUT]: { resultType: 'vector', result: [] },
    })
    const consumers = {
      getByConsumerName: (name: string) =>
        name === 'agent-a' ? { system_id: 1 } : name === 'agent-b' ? { system_id: 2 } : undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 1 ? { id: 1, name: 'CRM' } : id === 2 ? { id: 2, name: 'CRM' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const svc = new MetricsService({ prom: prom as any, consumers, systems })
    const rows = await svc.overviewByBusinessSystem('30d')
    // 两个不同系统都叫 CRM → 按 ID 各自成行，不合并为 150
    expect(rows).toEqual([
      { businessSystem: 'CRM', total: 100, system_id: 1 },
      { businessSystem: 'CRM', total: 50, system_id: 2 },
    ])
  })

  test('overviewByBusinessSystem 未知 consumer 归入 未知', async () => {
    const prom = fakeProm({ [M_INPUT]: fx('prom-by-consumer.json').data })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: { getByConsumerName: () => undefined } as any, systems: {} as any })
    const rows = await svc.overviewByBusinessSystem('30d')
    expect(rows).toEqual([{ businessSystem: '未知', total: 150, system_id: null }])
  })

  test('overviewByBusinessSystem 外部接入消费者用量按 system_id 归入系统行（读路径零改动即生效）', async () => {
    // 回归钉桩：外部消费者与平台消费者共用同一读路径（ai_consumer → system_id → name），
    // 只要 consumers 表有该名字，用量即自动从「未知」桶归入系统行，无需任何看板代码改动。
    const prom = fakeProm({ [M_INPUT]: { resultType: 'vector', result: [
      { metric: { ai_consumer: 'ext-agent' }, value: [1790812800, '120'] },
    ] } })
    const consumers = {
      getByConsumerName: (name: string) => (name === 'ext-agent' ? { system_id: 9 } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 9 ? { id: 9, name: '外部系统' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const svc = new MetricsService({ prom: prom as any, consumers, systems })
    expect(await svc.overviewByBusinessSystem('30d')).toEqual([
      { businessSystem: '外部系统', total: 120, system_id: 9 },
    ])
  })
})

describe('MetricsService 全局聚合（整体看板）', () => {
  test('globalSummary 聚合全体 5 指标并计算均值，PromQL 不带 ai_consumer 过滤', async () => {
    const prom = fakeProm({
      [M_INPUT]: scalar('100'),
      [M_OUTPUT]: scalar('50'),
      [M_COUNT]: scalar('10'),
      route_upstream_model_consumer_metric_llm_service_duration: scalar('2000'),
      route_upstream_model_consumer_metric_llm_first_token_duration: scalar('500'),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const s = await svc.globalSummary('30d')
    expect(s).toEqual({ inputToken: 100, outputToken: 50, requests: 10, avgFirstTokenMs: 50, avgServiceMs: 200 })
    // 整体口径：所有表达式均不得按 ai_consumer 过滤
    expect(prom.calls.length).toBe(5)
    expect(prom.calls.every((c) => !c.includes('ai_consumer='))).toBe(true)
  })

  test('globalSummary 请求数为 0 时均值为 null', async () => {
    const prom = fakeProm({ [M_COUNT]: scalar('0') })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const s = await svc.globalSummary('30d')
    expect(s.avgServiceMs).toBeNull()
    expect(s.avgFirstTokenMs).toBeNull()
  })

  test('globalSummary 传入 atIso 时转发为 prom.query 的求值时刻（影子校验区间对齐）', async () => {
    const times: (string | undefined)[] = []
    const prom = {
      query: async (_promql: string, time?: string) => {
        times.push(time)
        return { resultType: 'vector', result: [] }
      },
      queryRange: async () => ({ resultType: 'matrix', result: [] }),
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    await svc.globalSummary('day', '2026-10-27T16:00:00.000Z')
    expect(times.length).toBe(5)
    expect(times.every((t) => t === '2026-10-27T16:00:00.000Z')).toBe(true)
  })

  test('globalByModel 按 ai_model 聚合全体（无 ai_consumer 过滤）', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-by-model.json').data,
      [M_OUTPUT]: { resultType: 'vector', result: [{ metric: { ai_model: 'gpt-4' }, value: [1790812800, '30'] }] },
      [M_COUNT]: { resultType: 'vector', result: [{ metric: { ai_model: 'gpt-4' }, value: [1790812800, '8'] }] },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const rows = await svc.globalByModel('30d')
    expect(rows).toEqual([
      { model: 'gpt-4', input: 100, output: 30, requests: 8 },
      { model: 'gpt-3.5', input: 40, output: 0, requests: 0 },
    ])
    expect(prom.calls.every((c) => !c.includes('ai_consumer='))).toBe(true)
  })

  test('globalByModel 空结果 → []', async () => {
    const prom = fakeProm({})
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    expect(await svc.globalByModel('30d')).toEqual([])
  })

  test('globalTimeseries 合并全体序列并把桶结束回标为桶起点', async () => {
    const prom = fakeProm({
      [M_INPUT]: fx('prom-matrix.json').data,
      [M_OUTPUT]: { resultType: 'matrix', result: [{ metric: {}, values: [[1790812800, '3']] }] },
      [M_COUNT]: { resultType: 'matrix', result: [{ metric: {}, values: [[1790726400, '2'], [1790812800, '4']] }] },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any, consumers: {} as any, systems: {} as any })
    const rows = await svc.globalTimeseries('day', '1790726400', '1790812800')
    expect(rows).toEqual([
      { ts: '2026-09-29T00:00:00.000Z', input: 5, output: 0, requests: 2 },
      { ts: '2026-09-30T00:00:00.000Z', input: 7, output: 3, requests: 4 },
    ])
    expect(prom.calls.every((c) => !c.includes('ai_consumer='))).toBe(true)
  })
})
