import { describe, test, expect } from 'vitest'
import {
  aggregateBySystem,
  buildGlobalExpr,
  MetricsService,
  M_INPUT,
  M_OUTPUT,
  M_COUNT,
} from '../src/lib/metrics/metricsService'

describe('metricsService 纯函数', () => {
  test('buildGlobalExpr 生成不带 ai_consumer 过滤的全体聚合表达式', () => {
    expect(buildGlobalExpr(M_INPUT, '30d')).toBe(
      'sum(increase(route_upstream_model_consumer_metric_input_token[30d]))',
    )
    expect(buildGlobalExpr('m', '7d', 'ai_model')).toBe('sum by (ai_model) (increase(m[7d]))')
    // UI 窗口词归一化 + 非法窗口抛错
    expect(buildGlobalExpr('m', 'month')).toBe('sum(increase(m[30d]))')
    expect(() => buildGlobalExpr('m', 'bogus')).toThrow(/invalid promql window/)
  })

  test('buildGlobalExpr 超大窗口(>366d)抛错, 边界内合法（M6）', () => {
    expect(() => buildGlobalExpr('m', '99999d')).toThrow(/too large/)
    expect(() => buildGlobalExpr('m', '367d')).toThrow(/too large/)
    expect(buildGlobalExpr('m', '366d')).toContain('[366d]')
  })
})

describe('aggregateBySystem 纯函数（consumer→system 归并，读写分离后由 UsageQueryService 独用）', () => {
  test('按系统 ID 聚合、用系统名展示、总量降序', () => {
    const consumers = {
      getByConsumerName: (name: string) =>
        name === 'agent-a' ? { system_id: 1 } : name === 'agent-b' ? { system_id: 2 } : undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 1 ? { id: 1, name: 'CRM' } : id === 2 ? { id: 2, name: 'ERP' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const rows = aggregateBySystem(
      // 插入序与降序相反，验证确按 total 排序而非沿用 Map 迭代序
      new Map([
        ['agent-a', 50],
        ['agent-b', 100],
      ]),
      consumers,
      systems,
    )
    expect(rows).toEqual([
      { businessSystem: 'ERP', total: 100, system_id: 2 },
      { businessSystem: 'CRM', total: 50, system_id: 1 },
    ])
  })

  test('同名不同系统按 ID 分开统计（不因名称合并）', () => {
    const consumers = {
      getByConsumerName: (name: string) => (name === 'agent-a' ? { system_id: 1 } : { system_id: 2 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => ({ id, name: 'CRM' }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const rows = aggregateBySystem(
      new Map([
        ['agent-a', 100],
        ['agent-b', 50],
      ]),
      consumers,
      systems,
    )
    // 两个不同系统都叫 CRM → 按 ID 各自成行，不合并为 150
    expect(rows).toEqual([
      { businessSystem: 'CRM', total: 100, system_id: 1 },
      { businessSystem: 'CRM', total: 50, system_id: 2 },
    ])
  })

  test('未知 consumer 归入单一 未知 桶（system_id=null）', () => {
    const consumers = {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      getByConsumerName: () => undefined,
    } as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const systems = { getById: () => undefined } as any
    expect(aggregateBySystem(new Map([['probe', 150]]), consumers, systems)).toEqual([
      { businessSystem: '未知', total: 150, system_id: null },
    ])
  })

  test('外部接入消费者用量按 system_id 归入系统行（读路径零改动即生效）', () => {
    // 回归钉桩：外部消费者与平台消费者共用同一读路径（ai_consumer → system_id → name），
    // 只要 consumers 表有该名字，用量即自动从「未知」桶归入系统行，无需任何看板代码改动。
    const consumers = {
      getByConsumerName: (name: string) => (name === 'ext-agent' ? { system_id: 9 } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    const systems = {
      getById: (id: number) => (id === 9 ? { id: 9, name: '外部系统' } : undefined),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any
    expect(aggregateBySystem(new Map([['ext-agent', 120]]), consumers, systems)).toEqual([
      { businessSystem: '外部系统', total: 120, system_id: 9 },
    ])
  })
})

/** 按 promql 中出现的指标名回放对应数据的假 prom。 */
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
    queryRange: async () => ({ resultType: 'matrix', result: [] }),
  }
}

const scalar = (v: string) => ({ resultType: 'vector', result: [{ metric: {}, value: [1790812800, v] }] })

describe('MetricsService（仅影子校验供数）', () => {
  test('globalSummary 聚合全体 5 指标并计算均值，PromQL 不带 ai_consumer 过滤', async () => {
    const prom = fakeProm({
      [M_INPUT]: scalar('100'),
      [M_OUTPUT]: scalar('50'),
      [M_COUNT]: scalar('10'),
      route_upstream_model_consumer_metric_llm_service_duration: scalar('2000'),
      route_upstream_model_consumer_metric_llm_first_token_duration: scalar('500'),
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any })
    const s = await svc.globalSummary('30d')
    expect(s).toEqual({ inputToken: 100, outputToken: 50, requests: 10, avgFirstTokenMs: 50, avgServiceMs: 200 })
    // 整体口径：所有表达式均不得按 ai_consumer 过滤
    expect(prom.calls.length).toBe(5)
    expect(prom.calls.every((c) => !c.includes('ai_consumer='))).toBe(true)
  })

  test('globalSummary 请求数为 0 时均值为 null', async () => {
    const prom = fakeProm({ [M_COUNT]: scalar('0') })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = new MetricsService({ prom: prom as any })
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
    const svc = new MetricsService({ prom: prom as any })
    await svc.globalSummary('day', '2026-10-27T16:00:00.000Z')
    expect(times.length).toBe(5)
    expect(times.every((t) => t === '2026-10-27T16:00:00.000Z')).toBe(true)
  })
})
