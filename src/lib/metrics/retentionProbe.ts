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

/**
 * 解析 Prometheus `storageRetention` 时长串 → 天（向下取整）。
 * 支持 Go duration 的单一单位形态（ms/s/m/h/d/w/y）；ms 用除法而非倒数乘法，避免浮点误差
 * （如 5184000000ms 精确得 60，而非 59.999…→floor 59）。复合时长（1h30m）、裸数字、
 * 非法串与不足 1 天一律返回 null，交回退到配置值。
 */
export function parseRetentionDays(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w|y)$/.exec(raw.trim())
  if (!m) return null
  const n = Number(m[1])
  let days: number
  switch (m[2]) {
    case 'ms':
      days = n / 86_400_000
      break
    case 's':
      days = n / 86_400
      break
    case 'm':
      days = n / 1_440
      break
    case 'h':
      days = n / 24
      break
    case 'd':
      days = n
      break
    case 'w':
      days = n * 7
      break
    case 'y':
      days = n * 365
      break
    default:
      return null
  }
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
