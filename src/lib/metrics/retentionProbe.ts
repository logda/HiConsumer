/**
 * 上游指标保留期探测器（默认实现）：读取 Prometheus `/api/v1/status/runtimeinfo` 的
 * `storageRetention`，换算为可恢复天数，供 UsageRollupCollector 计算回填边界。
 *
 * best-effort 契约（spec §8.3 / R3）：探测用于「不硬编码上游保留期」——上游 Higress 侧
 * 只留存近 N 天且后期可能调整，故优先探测实际值。任何失败（版本不支持该字段、网络/DNS 错误、
 * 非 JSON 响应、时长串不可解析、不足 1 天）一律返回 null，由 collector 回退到
 * METRICS_SOURCE_RETENTION_DAYS 配置值；探测器自身绝不抛错，避免拖垮后台任务。
 */
import type { RetentionProbe } from './usageRollupCollector'

/** 探测超时：runtimeinfo 是本地轻量端点，5s 足够；超时即视为不可探测。 */
const PROBE_TIMEOUT_MS = 5_000

/** runtimeinfo 响应体的最小子集（只取 storageRetention）。 */
interface RuntimeInfoEnvelope {
  status?: string
  data?: { storageRetention?: string }
}

/** 各单位 → 毫秒（model.Duration 内部即 ms 表示；y=365d、w=7d，与 Prometheus 一致）。 */
const MS_PER_UNIT: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
}

/** 单段 <数字><单位>；g 标志用于逐段扫描复合时长（matchAll 内部克隆正则，不共享 lastIndex）。 */
const SEGMENT_RE = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)/g

/**
 * 解析 Prometheus `storageRetention` 时长串 → 天（向下取整）。
 * runtimeinfo 的 storageRetention 由 model.Duration 序列化，通常是单一单位（'15d'/'60d'/'5184000000ms'），
 * 但也可能带日以下残差而呈复合形态（如 '1d12h'）；序列化细节随版本而变、不应假定，故按「相邻多段累加」
 * 稳健解析：逐段换算为整数毫秒求和，再一次性除以 86400000 取整天——以 ms 为公分母避免倒数乘法的浮点漂移
 * （5184000000ms 精确得 60，非 59）。段间有空隙 / 前后有杂字符 / 无任何段 / 不足 1 天，一律返回 null，
 * 交回退到配置值（best-effort）。
 */
export function parseRetentionDays(raw: string): number | null {
  const text = raw.trim()
  if (!text) return null
  let totalMs = 0
  let segments = 0
  let cursor = 0
  for (const m of text.matchAll(SEGMENT_RE)) {
    // 段必须首尾相接（model.Duration 不在段间留空白）；出现空隙即视为非法
    if (m.index !== cursor) return null
    totalMs += Number(m[1]) * MS_PER_UNIT[m[2]]
    cursor = m.index + m[0].length
    segments++
  }
  if (segments === 0 || cursor !== text.length) return null
  const days = totalMs / 86_400_000
  return Number.isFinite(days) && days >= 1 ? Math.floor(days) : null
}

/**
 * 构造基于 Prometheus runtimeinfo 的保留期探测器。
 * @param baseUrl Prometheus 基址（尾部斜杠会被剥离）；与 PrometheusClient 各自持有，
 *   因后者 baseUrl 为私有、且无 runtimeinfo 方法，故此处独立拼接。
 * @param fetchImpl 可注入的 fetch（默认全局 fetch），便于测试。
 */
export function createPrometheusRetentionProbe(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): RetentionProbe {
  const base = baseUrl.replace(/\/+$/, '')
  return {
    async probe(): Promise<number | null> {
      try {
        const res = await fetchImpl(`${base}/api/v1/status/runtimeinfo`, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        })
        if (!res.ok) return null
        const body = (await res.json()) as RuntimeInfoEnvelope
        const raw = body?.data?.storageRetention
        if (typeof raw !== 'string') return null
        return parseRetentionDays(raw)
      } catch {
        // 网络/DNS/超时/非 JSON 响应体：一律视为不可探测
        return null
      }
    },
  }
}
