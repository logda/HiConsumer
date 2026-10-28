/**
 * Token 用量统计服务：基于 Higress ai-statistics 暴露的 Prometheus counter，
 * 按消费者聚合 input/output token、请求数、时延，并支持按模型、时间序列、
 * TopN、按业务系统的多维视图。指标名见 Ruling#13。
 */
import type { PromData } from './prometheusClient'

/** ai-statistics 指标前缀（counter，均用 increase(...[window])）。 */
const PREFIX = 'route_upstream_model_consumer_metric_'
export const M_INPUT = `${PREFIX}input_token`
export const M_OUTPUT = `${PREFIX}output_token`
export const M_SERVICE = `${PREFIX}llm_service_duration` // 累计服务耗时(ms)
export const M_COUNT = `${PREFIX}llm_duration_count` // 请求数
export const M_FIRST = `${PREFIX}llm_first_token_duration` // 累计首 token 耗时(ms)

export type Granularity = 'hour' | 'day' | 'week' | 'month'

/** 每个粒度对应的 query_range step 与 increase 窗口（对齐，避免桶间重叠/漏计）。 */
const STEP: Record<Granularity, string> = { hour: '1h', day: '1d', week: '7d', month: '30d' }
/** 每个粒度对应的桶时长(ms)，用于把 Prometheus 采样点(桶结束时刻)回标为桶起点。 */
const STEP_MS: Record<Granularity, number> = {
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
  month: 2_592_000_000, // 30d
}

/** UI 窗口词 → Prometheus 时长；`month` 采用滚动 30d（spec §8.3）。 */
export const WINDOW: Record<'day' | 'week' | 'month', string> = { day: '1d', week: '7d', month: '30d' }

/** 各时长单位换算成天的近似系数（仅用于窗口上界校验，M6）。 */
const UNIT_DAYS: Record<string, number> = { s: 1 / 86400, m: 1 / 1440, h: 1 / 24, d: 1, w: 7, y: 365 }

/**
 * 归一化并校验 PromQL 时长窗口：接受 UI 词('day'/'week'/'month')或裸时长('30d'/'7d')。
 * 非法值抛错，杜绝把 `[month]` 之类拼进 PromQL 造成远端 parse error，并阻断经 window 的注入。
 */
function normalizeWindow(w: string): string {
  const mapped = WINDOW[w as keyof typeof WINDOW] ?? w
  const m = /^(\d+)([smhdwy])$/.exec(mapped)
  if (!m) throw new Error(`invalid promql window: ${w}`)
  // 上界（M6）：拒绝超大窗口（如 99999d）拖垮 Prometheus；封顶 366d 足以覆盖滚动年/自然月需求。
  if (Number(m[1]) * UNIT_DAYS[m[2]] > 366) throw new Error(`promql window too large: ${w}`)
  return mapped
}

/** 转义 label matcher 值中的 `\` 与 `"`，防止 consumerName 闭合 matcher 注入 PromQL。 */
function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export interface UsageSummary {
  inputToken: number
  outputToken: number
  requests: number
  avgFirstTokenMs: number | null
  avgServiceMs: number | null
}

/** 按业务系统聚合行：total 依调用方法为 Token 总量或调用量(请求数)；未知桶 system_id 为 null。 */
export interface SystemUsageRow {
  businessSystem: string
  total: number
  system_id: number | null
}

/** Prometheus 端口（PrometheusClient 结构化满足）。 */
export interface PromPort {
  query(promql: string, time?: string): Promise<PromData>
  queryRange(promql: string, start: string, end: string, step: string): Promise<PromData>
}

/** 仓储端口：把 ai_consumer 映射到所属系统所需的最小读能力（方案§7：按系统 ID 聚合）。 */
export interface ConsumersPort {
  getByConsumerName(name: string): { system_id: number } | undefined
}
export interface SystemsPort {
  getById(id: number): { id: number; name: string } | undefined
}

export interface MetricsServiceDeps {
  prom: PromPort
  consumers: ConsumersPort
  systems: SystemsPort
}

/**
 * 生成单消费者聚合表达式：
 * 无分组 → `sum(increase(metric{ai_consumer="name"}[window]))`；
 * 有分组 → `sum by (label) (increase(metric{ai_consumer="name"}[window]))`。
 */
export function buildConsumerExpr(
  metric: string,
  consumerName: string,
  window: string,
  groupBy?: 'ai_model' | 'ai_route',
): string {
  const win = normalizeWindow(window)
  const inc = `increase(${metric}{ai_consumer="${escapeLabel(consumerName)}"}[${win}])`
  return groupBy ? `sum by (${groupBy}) (${inc})` : `sum(${inc})`
}

/**
 * 生成全体消费者聚合表达式（overview / 整体看板用，不按 ai_consumer 过滤）：
 * 无分组 → `sum(increase(metric[window]))`；有分组 → `sum by (label) (increase(metric[window]))`。
 * by 收窄为字面量联合，杜绝经 label 名注入 PromQL（M2）。
 */
export function buildGlobalExpr(
  metric: string,
  window: string,
  groupBy?: 'ai_consumer' | 'ai_model' | 'ai_route',
): string {
  const inc = `increase(${metric}[${normalizeWindow(window)}])`
  return groupBy ? `sum by (${groupBy}) (${inc})` : `sum(${inc})`
}

/** 全体消费者聚合表达式（overview 用）。委托 buildGlobalExpr，保持单一 PromQL 生成口径。 */
function buildOverviewExpr(metric: string, window: string, by: 'ai_consumer' | 'ai_model' | 'ai_route'): string {
  return buildGlobalExpr(metric, window, by)
}

/** 纯函数：按 UTC 自然月分组求和，输出按月份升序。 */
export function monthBuckets(daily: { ts: string; value: number }[]): { month: string; total: number }[] {
  const map = new Map<string, number>()
  for (const d of daily) {
    const dt = new Date(d.ts)
    const month = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`
    map.set(month, (map.get(month) ?? 0) + d.value)
  }
  return [...map.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([month, total]) => ({ month, total }))
}

/** 取 vector 首元素的标量值；空结果/非法值 → 0。 */
function firstScalar(data: PromData): number {
  const s = data?.result?.[0]
  return toNum(s?.value?.[1])
}

/** 把 vector 结果按指定 label 展开为 {key, value} 列表；缺失该 label 的序列归入 '未知'。 */
function vectorPairs(data: PromData, label: string): { key: string; value: number }[] {
  return (data?.result ?? []).map((s) => ({ key: s.metric?.[label] || '未知', value: toNum(s.value?.[1]) }))
}

/**
 * 把 matrix 首序列展开为 ISO ts → value 映射。
 * 前提：入参来自 `sum(increase(...))`（无 by 分组）→ 恒为单序列，故只读 result[0]。
 * Prometheus 在采样时刻 T 的 `increase(m[step])` 覆盖区间 (T-step, T]，即 T 是**桶结束**；
 * 这里减去 stepMs 把 ts 回标为**桶起点**，使折线图 X 轴与 monthBuckets 的自然月归属正确。
 */
function matrixToTsMap(data: PromData, stepMs: number): Map<string, number> {
  const m = new Map<string, number>()
  for (const [ts, val] of data?.result?.[0]?.values ?? []) {
    m.set(new Date(Number(ts) * 1000 - stepMs).toISOString(), toNum(val))
  }
  return m
}

function toNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 由 5 个标量组装用量概要；均值分母为请求数（0 → null）。单消费者与全局共用。 */
function summarize(
  inputToken: number,
  outputToken: number,
  requests: number,
  service: number,
  first: number,
): UsageSummary {
  return {
    inputToken,
    outputToken,
    requests,
    // 近似(Ruling#14)：严格应除以流式请求数(llm_stream_duration_count)，此处以总请求数为分母，
    // 纯非流式请求会稀释首 token 均值；分母为 0 → null。
    avgFirstTokenMs: requests > 0 ? first / requests : null,
    avgServiceMs: requests > 0 ? service / requests : null,
  }
}

/** 合并按 ai_model 的 input/output/requests 三次向量查询（单消费者与全局共用）。 */
function mergeByModel(
  inData: PromData,
  outData: PromData,
  countData: PromData,
): { model: string; input: number; output: number; requests: number }[] {
  const map = new Map<string, { model: string; input: number; output: number; requests: number }>()
  for (const { key, value } of vectorPairs(inData, 'ai_model')) {
    map.set(key, { model: key, input: value, output: 0, requests: 0 })
  }
  for (const { key, value } of vectorPairs(outData, 'ai_model')) {
    const row = map.get(key)
    if (row) row.output += value
    else map.set(key, { model: key, input: 0, output: value, requests: 0 })
  }
  for (const { key, value } of vectorPairs(countData, 'ai_model')) {
    const row = map.get(key)
    if (row) row.requests += value
    else map.set(key, { model: key, input: 0, output: 0, requests: value })
  }
  return [...map.values()]
}

/** 合并 input/output/requests 三条 matrix（已回标桶起点）为时间序列点（单消费者与全局共用）。 */
function mergeTimeseries(
  inData: PromData,
  outData: PromData,
  countData: PromData,
  stepMs: number,
): { ts: string; input: number; output: number; requests: number }[] {
  const inMap = matrixToTsMap(inData, stepMs)
  const outMap = matrixToTsMap(outData, stepMs)
  const reqMap = matrixToTsMap(countData, stepMs)
  const tsSet = new Set<string>([...inMap.keys(), ...outMap.keys(), ...reqMap.keys()])
  return [...tsSet]
    .sort()
    .map((ts) => ({ ts, input: inMap.get(ts) ?? 0, output: outMap.get(ts) ?? 0, requests: reqMap.get(ts) ?? 0 }))
}

/**
 * 把 consumer→值 映射按系统 ID 聚合为展示行并降序（纯函数，MetricsService 与 UsageQueryService 共用）：
 * ai_consumer → consumers.system_id → systems.name。以**系统 ID** 为聚合键（系统更名不改变统计主体、
 * 同名不同系统不合并），仅用系统名称展示；无法关联到系统的消费者归入单一 '未知' 桶（system_id 为 null）。
 * 抽出为导出纯函数以避免查询服务逐字重写同构映射（R1），保持单一聚合口径。
 */
export function aggregateBySystem(
  byConsumer: Map<string, number>,
  consumers: ConsumersPort,
  systems: SystemsPort,
): SystemUsageRow[] {
  const bySystem = new Map<number | 'unknown', { id: number | null; name: string; total: number }>()
  for (const [consumerName, total] of byConsumer) {
    const consumer = consumers.getByConsumerName(consumerName)
    const system = consumer ? systems.getById(consumer.system_id) : undefined
    const key = system ? system.id : 'unknown'
    const entry = bySystem.get(key) ?? { id: system ? system.id : null, name: system?.name ?? '未知', total: 0 }
    entry.total += total
    bySystem.set(key, entry)
  }
  return [...bySystem.values()]
    .map(({ id, name, total }) => ({ businessSystem: name, total, system_id: id }))
    .sort((a, b) => b.total - a.total)
}

export class MetricsService {
  constructor(private deps: MetricsServiceDeps) {}

  /** 单消费者用量概要：5 个指标各发一次即时查询，均值分母为请求数（0 → null）。 */
  async consumerSummary(name: string, window: string): Promise<UsageSummary> {
    const [inputToken, outputToken, requests, service, first] = await Promise.all([
      this.scalar(M_INPUT, name, window),
      this.scalar(M_OUTPUT, name, window),
      this.scalar(M_COUNT, name, window),
      this.scalar(M_SERVICE, name, window),
      this.scalar(M_FIRST, name, window),
    ])
    return summarize(inputToken, outputToken, requests, service, first)
  }

  /**
   * 整体看板：全体消费者用量概要（无 ai_consumer 过滤），均值口径与单消费者一致。
   * atIso 可选：指定即时查询的求值时刻（ISO），用于影子校验把 live 区间对齐到已闭合自然日；
   * 省略则在 Prometheus 端按 now 求值。
   */
  async globalSummary(window: string, atIso?: string): Promise<UsageSummary> {
    const [inputToken, outputToken, requests, service, first] = await Promise.all([
      this.scalarGlobal(M_INPUT, window, atIso),
      this.scalarGlobal(M_OUTPUT, window, atIso),
      this.scalarGlobal(M_COUNT, window, atIso),
      this.scalarGlobal(M_SERVICE, window, atIso),
      this.scalarGlobal(M_FIRST, window, atIso),
    ])
    return summarize(inputToken, outputToken, requests, service, first)
  }

  /** 单消费者按模型拆分 input/output/requests（应用层按 ai_model 合并三次查询）。 */
  async consumerByModel(name: string, window: string): Promise<{ model: string; input: number; output: number; requests: number }[]> {
    const [inData, outData, countData] = await Promise.all([
      this.deps.prom.query(buildConsumerExpr(M_INPUT, name, window, 'ai_model')),
      this.deps.prom.query(buildConsumerExpr(M_OUTPUT, name, window, 'ai_model')),
      this.deps.prom.query(buildConsumerExpr(M_COUNT, name, window, 'ai_model')),
    ])
    return mergeByModel(inData, outData, countData)
  }

  /** 整体看板：全体消费者按模型拆分（无 ai_consumer 过滤），合并逻辑与单消费者一致。 */
  async globalByModel(window: string): Promise<{ model: string; input: number; output: number; requests: number }[]> {
    const [inData, outData, countData] = await Promise.all([
      this.deps.prom.query(buildGlobalExpr(M_INPUT, window, 'ai_model')),
      this.deps.prom.query(buildGlobalExpr(M_OUTPUT, window, 'ai_model')),
      this.deps.prom.query(buildGlobalExpr(M_COUNT, window, 'ai_model')),
    ])
    return mergeByModel(inData, outData, countData)
  }

  /**
   * 单消费者时间序列（input/output/requests 按时间戳合并）。返回的 ts 是**桶起点**（ISO），
   * 即该点用量覆盖 [ts, ts+step)。自然月视图 = 本方法('day') 后 monthBuckets。
   */
  async consumerTimeseries(
    name: string,
    g: Granularity,
    start: string,
    end: string,
  ): Promise<{ ts: string; input: number; output: number; requests: number }[]> {
    const step = STEP[g]
    const [inData, outData, countData] = await Promise.all([
      this.deps.prom.queryRange(buildConsumerExpr(M_INPUT, name, step), start, end, step),
      this.deps.prom.queryRange(buildConsumerExpr(M_OUTPUT, name, step), start, end, step),
      this.deps.prom.queryRange(buildConsumerExpr(M_COUNT, name, step), start, end, step),
    ])
    return mergeTimeseries(inData, outData, countData, STEP_MS[g])
  }

  /**
   * 整体看板：全体消费者时间序列（无 ai_consumer 过滤）。
   * 与 consumerTimeseries 同构，ts 为桶起点（ISO）；自然月视图 = 本方法('day') 后 monthBuckets。
   */
  async globalTimeseries(
    g: Granularity,
    start: string,
    end: string,
  ): Promise<{ ts: string; input: number; output: number; requests: number }[]> {
    const step = STEP[g]
    const [inData, outData, countData] = await Promise.all([
      this.deps.prom.queryRange(buildGlobalExpr(M_INPUT, step), start, end, step),
      this.deps.prom.queryRange(buildGlobalExpr(M_OUTPUT, step), start, end, step),
      this.deps.prom.queryRange(buildGlobalExpr(M_COUNT, step), start, end, step),
    ])
    return mergeTimeseries(inData, outData, countData, STEP_MS[g])
  }

  /**
   * 按业务系统 TOKEN 用量（Token 总量）：ai_consumer → consumers.system_id → systems.name。
   * 以**系统 ID** 为聚合键（系统更名不改变统计主体、同名不同系统不合并），仅用系统名称展示；
   * 无法关联到系统的消费者归入单一 '未知' 桶（system_id 为 null）。
   * 返回行携带 system_id，供看板「按业务系统」行点击下钻。
   */
  async overviewByBusinessSystem(window: string): Promise<SystemUsageRow[]> {
    return this.rowsBySystem(await this.totalsByConsumer(window))
  }

  /** 按业务系统调用量（请求数）：按 ai_consumer 聚合 M_COUNT 后经与 Token 相同的 consumer→system 映射（共用 rowsBySystem）。 */
  async overviewByBusinessSystemRequests(window: string): Promise<SystemUsageRow[]> {
    const data = await this.deps.prom.query(buildOverviewExpr(M_COUNT, window, 'ai_consumer'))
    const byConsumer = new Map<string, number>()
    for (const { key, value } of vectorPairs(data, 'ai_consumer')) byConsumer.set(key, value)
    return this.rowsBySystem(byConsumer)
  }

  /** consumer→值 映射按系统 ID 聚合为展示行并降序（委托导出纯函数 aggregateBySystem，保持单一口径）。 */
  private rowsBySystem(byConsumer: Map<string, number>): SystemUsageRow[] {
    return aggregateBySystem(byConsumer, this.deps.consumers, this.deps.systems)
  }

  private async scalar(metric: string, name: string, window: string): Promise<number> {
    return firstScalar(await this.deps.prom.query(buildConsumerExpr(metric, name, window)))
  }

  /** 全体消费者标量聚合（整体看板用，不按 ai_consumer 过滤）；atIso 转发为即时查询求值时刻。 */
  private async scalarGlobal(metric: string, window: string, atIso?: string): Promise<number> {
    return firstScalar(await this.deps.prom.query(buildGlobalExpr(metric, window), atIso))
  }

  /** 查 input/output 两次全体消费者聚合，应用层按 ai_consumer 合并为总量。 */
  private async totalsByConsumer(window: string): Promise<Map<string, number>> {
    const [inData, outData] = await Promise.all([
      this.deps.prom.query(buildOverviewExpr(M_INPUT, window, 'ai_consumer')),
      this.deps.prom.query(buildOverviewExpr(M_OUTPUT, window, 'ai_consumer')),
    ])
    const totals = new Map<string, number>()
    for (const data of [inData, outData]) {
      for (const { key, value } of vectorPairs(data, 'ai_consumer')) {
        totals.set(key, (totals.get(key) ?? 0) + value)
      }
    }
    return totals
  }
}
