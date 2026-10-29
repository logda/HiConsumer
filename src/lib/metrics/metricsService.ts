/**
 * Token 用量统计：读写分离后仅保留「影子校验供数」能力——globalSummary(window, atIso) 供
 * UsageRollupScheduler 把 SQLite 日汇总与 live 实时口径对比；看板多维视图已收敛至 UsageQueryService
 * 只读日汇总。导出的纯函数（aggregateBySystem、M_* 指标名、表达式构造）为采集器与读侧共用。
 */
import type { PromData } from './prometheusClient'

/** ai-statistics 指标前缀（counter，均用 increase(...[window])）。 */
const PREFIX = 'route_upstream_model_consumer_metric_'
export const M_INPUT = `${PREFIX}input_token`
export const M_OUTPUT = `${PREFIX}output_token`
export const M_SERVICE = `${PREFIX}llm_service_duration` // 累计服务耗时(ms)
export const M_COUNT = `${PREFIX}llm_duration_count` // 请求数
export const M_FIRST = `${PREFIX}llm_first_token_duration` // 累计首 token 耗时(ms)

/** UI 窗口词 → Prometheus 时长；`month` 采用滚动 30d（spec §8.3）。normalizeWindow 依赖，不再导出。 */
const WINDOW: Record<'day' | 'week' | 'month', string> = { day: '1d', week: '7d', month: '30d' }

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

/** 影子校验只需全体标量聚合，不涉及 consumer→system 归并（那是读侧 aggregateBySystem 的职责）。 */
export interface MetricsServiceDeps {
  prom: PromPort
}

/**
 * 生成全体消费者聚合表达式（影子校验/采集器用，不按 ai_consumer 过滤）：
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

/** 取 vector 首元素的标量值；空结果/非法值 → 0。 */
function firstScalar(data: PromData): number {
  const s = data?.result?.[0]
  return toNum(s?.value?.[1])
}

function toNum(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 由 5 个标量组装用量概要；均值分母为请求数（0 → null）。 */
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

/**
 * 把 consumer→值 映射按系统 ID 聚合为展示行并降序（纯函数，与读侧 UsageQueryService 共用）：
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

  /**
   * 全体消费者用量概要（无 ai_consumer 过滤）：影子校验的 live 对比口径，均值分母为请求数（0 → null）。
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

  /** 全体消费者标量聚合；atIso 转发为即时查询求值时刻。 */
  private async scalarGlobal(metric: string, window: string, atIso?: string): Promise<number> {
    return firstScalar(await this.deps.prom.query(buildGlobalExpr(metric, window), atIso))
  }
}
