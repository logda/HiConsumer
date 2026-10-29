/**
 * 重建任务历史看板的纯展示函数（spec §6.3）：与页面组件分离，便于无组件测试基础设施下单测。
 * 全部为无副作用的字符串/JSON 变换：时间戳一律按 UTC ISO 串处理，脏数据一律降级为占位符而不抛错。
 */

/** 当次任务的异常日快照（后端 RollupJobDetail 序列化后的 JSON 文本，见 lib/db/rollupJobs.repo）。 */
export interface JobDetail {
  failedDates: string[]
  failedTotal: number
  unavailableDates: string[]
  unavailableTotal: number
}

/** UTC 标注版时间：避免 +08:00 管理员把 UTC 误读为本地时刻（8h 偏差）；空值显示破折号。 */
export function fmtTime(iso: string | null): string {
  return iso ? `${iso.replace('T', ' ').slice(0, 19)} UTC` : '—'
}

/**
 * 耗时：未结束显示「进行中」；否则按 s / m s / h m 三档取整（spec §6.3 钉死格式）。
 * 时间戳不可解析（NaN）显示破折号，负差夹为 0。
 */
export function fmtDuration(startIso: string, endIso: string | null): string {
  if (!endIso) return '进行中'
  const ms = Date.parse(endIso) - Date.parse(startIso)
  if (!Number.isFinite(ms)) return '—'
  const secs = Math.max(0, Math.round(ms / 1000))
  if (secs < 60) return `${secs}s`
  if (secs < 3600) return `${Math.floor(secs / 60)}m ${secs % 60}s`
  return `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`
}

/**
 * detail 反序列化：NULL/非法 JSON/结构缺失一律返回 null，由调用方降级为「不展示清单」，
 * 避免脏数据把整页炸白（后端 detail 是自由文本 JSON，前端不做信任假设）。
 */
export function parseDetail(raw: string | null): JobDetail | null {
  if (!raw) return null
  try {
    const d = JSON.parse(raw) as Partial<JobDetail>
    if (!Array.isArray(d.failedDates) || !Array.isArray(d.unavailableDates)) return null
    return {
      failedDates: d.failedDates,
      failedTotal: d.failedTotal ?? d.failedDates.length,
      unavailableDates: d.unavailableDates,
      unavailableTotal: d.unavailableTotal ?? d.unavailableDates.length,
    }
  } catch {
    return null
  }
}
