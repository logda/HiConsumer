'use client'

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from './api'

/**
 * 统计数据状态卡（管理端诊断 + 手工重建，spec §8.1/§10/§12.2）：
 * - 读 `GET /api/admin/metrics/rollups/status` 展示 bootstrap 进度、数据截至/可归档起始、来源保留期、
 *   当前任务进度与最后错误；有任务在跑时每 5s 轮询刷新。
 * - 两个日期 input +「开始重建」→ `POST /api/admin/metrics/rollups/rebuild`：受理（202）后刷新并提示，
 *   忙（409）提示「已有任务运行中」，其余 400 给出校验规则提示。日期/跨度/tz 昨日校验全在服务端（单一口径）。
 * - 401 复用 adminApi + clearToken + 跳登录（与其余管理端组件一致）。
 */

type BootstrapStatus = 'pending' | 'running' | 'blocked' | 'complete'
type JobType = 'bootstrap' | 'scheduled' | 'retry' | 'reconcile' | 'manual'

/** 前端 DTO：镜像后端 RollupState（略去恒为 1 的 id）。 */
interface RollupState {
  bootstrap_status: BootstrapStatus
  configured_backfill_days: string
  source_retention_days: number | null
  source_retention_mode: 'detected' | 'configured' | null
  actual_backfill_days: number | null
  available_from: string | null
  data_through: string | null
  current_job_type: JobType | null
  job_from: string | null
  job_to: string | null
  job_total_days: number | null
  job_completed_days: number | null
  last_success_at: string | null
  last_error: string | null
  validation_detail: string | null
  updated_at: string
}

const BOOTSTRAP_LABEL: Record<BootstrapStatus, string> = {
  pending: '待回填',
  running: '回填中',
  blocked: '已阻断',
  complete: '已完成',
}
const BOOTSTRAP_BADGE: Record<BootstrapStatus, string> = {
  pending: 'badge-pending',
  running: 'badge-pending',
  blocked: 'badge-failed',
  complete: 'badge-active',
}
const JOB_LABEL: Record<JobType, string> = {
  bootstrap: '首次回填',
  scheduled: '每日结算',
  retry: '缺口重试',
  reconcile: '近 7 日重算',
  manual: '手工重建',
}
/** 重建被拒（400）时的规则提示：服务端 triggerRebuild 的校验口径（日历日/跨度≤366/结束≤昨日/起止顺序）。 */
const REBUILD_REJECT_HINT = '重建请求被拒绝：日期须为合法日历日、起始不晚于结束、跨度 ≤366 天，且结束日期不晚于昨日。'

/** 重建表单提示级别：ok=受理成功（绿）、warn=客户端/服务端拒绝（黄）、error=请求异常（红）。 */
type NoticeLevel = 'ok' | 'warn' | 'error'
interface Notice {
  level: NoticeLevel
  text: string
}

function fmtTime(iso: string | null): string {
  // 后端时间戳均为 UTC ISO 串；显式标注 UTC，避免 +08:00 管理员把 UTC 误读为本地时刻（8h 偏差）。
  return iso ? `${iso.replace('T', ' ').slice(0, 19)} UTC` : '—'
}
function retentionText(days: number | null, mode: 'detected' | 'configured' | null): string {
  if (days == null) return '—'
  const modeText = mode === 'detected' ? '探测' : mode === 'configured' ? '配置' : ''
  return modeText ? `${days} 天（${modeText}）` : `${days} 天`
}

export function RollupStatusCard() {
  const router = useRouter()
  const [state, setState] = useState<RollupState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  const handleErr = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      setError(err instanceof ApiError ? err.message : '加载失败')
    },
    [router],
  )

  const load = useCallback(async () => {
    try {
      setState(await adminApi<RollupState>('/api/admin/metrics/rollups/status'))
      setError(null)
    } catch (err) {
      handleErr(err)
    }
  }, [handleErr])

  useEffect(() => {
    void load()
  }, [load])

  // 有任务在跑（回填中/手工重建/结算）时每 5s 轮询进度；无任务则不轮询。
  const running = state?.bootstrap_status === 'running' || state?.current_job_type != null
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => void load(), 5000)
    return () => clearInterval(t)
  }, [running, load])

  const submitRebuild = useCallback(async () => {
    setNotice(null)
    if (!from || !to) {
      setNotice({ level: 'warn', text: '请填写重建的起止日期。' })
      return
    }
    // 客户端仅做「起止顺序」快速反馈，与服务端 triggerRebuild 的 invalid_range 同口径；
    // 日历日/跨度≤366/结束≤昨日等完整校验仍以服务端为准（单一口径，不在此重复实现）。
    if (from > to) {
      setNotice({ level: 'warn', text: '起始日期不能晚于结束日期。' })
      return
    }
    setSubmitting(true)
    try {
      await adminApi<{ accepted: boolean }>('/api/admin/metrics/rollups/rebuild', {
        method: 'POST',
        body: { from, to },
      })
      setNotice({ level: 'ok', text: '重建任务已受理，正在后台执行…' })
      await load()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        clearToken()
        router.replace('/admin/login')
        return
      }
      if (err instanceof ApiError && err.status === 409) {
        setNotice({ level: 'warn', text: '已有任务运行中，请等待其结束后再提交。' })
        await load()
      } else if (err instanceof ApiError && err.status === 400) {
        setNotice({ level: 'warn', text: REBUILD_REJECT_HINT })
      } else {
        setNotice({ level: 'error', text: err instanceof ApiError ? err.message : '重建请求失败' })
      }
    } finally {
      setSubmitting(false)
    }
  }, [from, to, load, router])

  // 当前任务进度文案（无任务则 null）：类型 + 已完成/总日数 + 区间。
  let jobText: string | null = null
  if (state?.current_job_type) {
    const parts = [JOB_LABEL[state.current_job_type]]
    if (state.job_completed_days != null && state.job_total_days != null) {
      parts.push(`${state.job_completed_days}/${state.job_total_days} 日`)
    }
    jobText = parts.join(' ')
    if (state.job_from && state.job_to) jobText += `（${state.job_from} ~ ${state.job_to}）`
  }

  return (
    <div className="card">
      <div className="row-between">
        <h2 style={{ margin: 0 }}>统计数据状态</h2>
        <button className="btn-ghost btn-sm" onClick={() => void load()} disabled={submitting}>
          刷新
        </button>
      </div>

      {error && (
        <div className="alert alert-error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}

      {!state && !error && <div className="muted" style={{ marginTop: 12 }}>加载中…</div>}

      {state && (
        <>
          <div style={{ marginTop: 12 }}>
            <span className={`badge ${BOOTSTRAP_BADGE[state.bootstrap_status]}`}>
              {BOOTSTRAP_LABEL[state.bootstrap_status]}
            </span>
            {jobText && (
              <span className="muted" style={{ marginLeft: 10 }}>
                正在执行：{jobText}
              </span>
            )}
          </div>

          <table style={{ marginTop: 12 }}>
            <tbody>
              <tr>
                <th style={{ textAlign: 'left' }}>数据截至</th>
                <td>{state.data_through ?? '—'}</td>
              </tr>
              <tr>
                <th style={{ textAlign: 'left' }}>可归档起始</th>
                <td>{state.available_from ?? '—'}</td>
              </tr>
              <tr>
                <th style={{ textAlign: 'left' }}>来源保留期</th>
                <td>{retentionText(state.source_retention_days, state.source_retention_mode)}</td>
              </tr>
              <tr>
                <th style={{ textAlign: 'left' }}>回填配置</th>
                <td>
                  {state.configured_backfill_days}
                  {state.actual_backfill_days != null ? `（实际 ${state.actual_backfill_days} 日）` : ''}
                </td>
              </tr>
              <tr>
                <th style={{ textAlign: 'left' }}>最后成功</th>
                <td>{fmtTime(state.last_success_at)}</td>
              </tr>
              <tr>
                <th style={{ textAlign: 'left' }}>更新时间</th>
                <td>{fmtTime(state.updated_at)}</td>
              </tr>
            </tbody>
          </table>

          {state.last_error && (
            <div className="alert alert-error" style={{ marginTop: 12 }}>
              最后错误：{state.last_error}
            </div>
          )}

          {state.validation_detail && (
            <details style={{ marginTop: 12 }}>
              <summary className="muted">校验详情（影子校验/回填逐日差异）</summary>
              <pre
                className="muted"
                style={{ marginTop: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12 }}
              >
                {state.validation_detail}
              </pre>
            </details>
          )}

          <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid #eef0f3' }}>
            <div className="field-hint" style={{ marginBottom: 8 }}>
              手工重建指定日期区间的日汇总（结束日期不晚于昨日，跨度 ≤366 天）。重建成功后将重新影子校验，通过则恢复自动读取日汇总。
            </div>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <label style={{ margin: 0 }}>
                起{' '}
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} disabled={submitting} />
              </label>
              <label style={{ margin: 0 }}>
                止{' '}
                <input type="date" value={to} onChange={(e) => setTo(e.target.value)} disabled={submitting} />
              </label>
              <button className="btn btn-sm" onClick={() => void submitRebuild()} disabled={submitting}>
                {submitting ? '提交中…' : '开始重建'}
              </button>
            </div>
            {notice && (
              <div className={`alert alert-${notice.level}`} style={{ marginTop: 12 }}>
                {notice.text}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
