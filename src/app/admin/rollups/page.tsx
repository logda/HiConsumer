'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { adminApi, ApiError, clearToken } from '../../components/api'
import { fmtDuration, fmtTime, parseDetail } from './format'

/**
 * 重建任务历史看板（spec 2026-10-29-rollup-jobs-board §6）：
 * - 读 `GET /api/admin/metrics/rollups/jobs` 列出每次采集任务（类型/触发者/区间/天数/成功·失败·过期/耗时/终态），
 *   支持类型 chips + 状态过滤与分页（每页 20），行点击展开当次「区间内台账异常日快照」与错误文案。
 * - 读 `GET /api/admin/metrics/rollups/status` 在表格上方渲染进行中横幅；有任务在跑（状态表有当前任务，或列表里有 running 行）
 *   时每 5s 同刷两者，结束自动停。
 * - 口径说明：任务行只反映采集层结果，不含影子校验与全局门控——状态表 blocked 的成因（last_error）在本页并列透出，详情以「数据看板」页状态卡为准。
 * - 纯展示函数（fmtTime/fmtDuration/parseDetail）在同目录 format.ts，由 tests/rollupsFormat.test.ts 覆盖。
 * - 401 复用 adminApi + clearToken + 跳登录（与其余管理端组件一致）。
 */

type JobType = 'bootstrap' | 'scheduled' | 'retry' | 'manual'
type JobStatus = 'running' | 'success' | 'partial' | 'failed'

/** 后端 RollupJobRow 原样返回（detail 为 JSON 字符串，展开时 parse）。 */
interface JobRow {
  id: number
  job_type: JobType
  actor: string
  from_date: string
  to_date: string
  total_days: number
  status: JobStatus
  succeeded: number
  failed: number
  unavailable: number
  error: string | null
  detail: string | null
  started_at: string
  finished_at: string | null
  updated_at: string
}

interface JobsPage {
  items: JobRow[]
  total: number
  page: number
  pageSize: number
}

/**
 * 横幅/blocked 提示所需的状态字段（RollupState 子集）：
 * - current_job_type 可能为 jobs 枚举外的值（状态表 JobType 还含 reconcile），故声明为 string；
 * - last_error 用于透出 blocked 的真实成因（回填采集失败 / 影子校验未通过 / 台账残留失败日 / 采集异常）。
 */
interface StatusLite {
  bootstrap_status: 'pending' | 'running' | 'blocked' | 'complete'
  current_job_type: string | null
  job_from: string | null
  job_to: string | null
  job_total_days: number | null
  job_completed_days: number | null
  last_error: string | null
}

const TYPE_LABEL: Record<JobType, string> = {
  bootstrap: '首次回填',
  scheduled: '每日结算',
  retry: '缺口重试',
  manual: '手工重建',
}
const STATUS_LABEL: Record<JobStatus, string> = {
  running: '进行中',
  success: '成功',
  partial: '部分成功',
  failed: '失败',
}
const STATUS_BADGE: Record<JobStatus, string> = {
  running: 'badge-pending',
  success: 'badge-active',
  partial: 'badge-synced',
  failed: 'badge-failed',
}
/**
 * 横幅标签表：状态表的 current_job_type 还可能是 reconcile（近 7 日重算，不落 jobs 表），
 * 补进标签表与状态卡同口径；枚举外的未知值仍由 `?? 原值` 兜底不崩。
 */
const BANNER_LABEL: Record<string, string> = { ...TYPE_LABEL, reconcile: '近 7 日重算' }
/** 类型过滤 chips：'' 表示全部（不传 type 参数）。 */
const TYPE_FILTERS: Array<{ value: '' | JobType; label: string }> = [
  { value: '', label: '全部' },
  { value: 'manual', label: '手工重建' },
  { value: 'bootstrap', label: '首次回填' },
  { value: 'scheduled', label: '每日结算' },
  { value: 'retry', label: '缺口重试' },
]
const PAGE_SIZE = 20

export default function RollupJobsPage() {
  const router = useRouter()
  const [rows, setRows] = useState<JobRow[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [typeF, setTypeF] = useState<'' | JobType>('')
  const [statusF, setStatusF] = useState<'' | JobStatus>('')
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [runningState, setRunningState] = useState<StatusLite | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 首屏加载完成前不显示空态（避免网络往返期间先闪「暂无任务记录。」再跳成表格）。
  const [loaded, setLoaded] = useState(false)
  // 请求序号守卫：5s 轮询与翻页/切过滤并发时，丢弃过期响应，防止旧数据覆盖新页。
  const seq = useRef(0)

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

  const loadJobs = useCallback(async () => {
    const mine = ++seq.current
    try {
      const sp = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) })
      if (typeF) sp.set('type', typeF)
      if (statusF) sp.set('status', statusF)
      const data = await adminApi<JobsPage>(`/api/admin/metrics/rollups/jobs?${sp.toString()}`)
      if (mine !== seq.current) return // 已有更新的请求发出，本次结果作废
      setRows(data.items)
      setTotal(data.total)
      setLoaded(true)
      setError(null)
    } catch (err) {
      if (mine !== seq.current) return
      handleErr(err)
    }
  }, [page, typeF, statusF, handleErr])

  const loadStatus = useCallback(async () => {
    try {
      setRunningState(await adminApi<StatusLite>('/api/admin/metrics/rollups/status'))
    } catch (err) {
      handleErr(err)
    }
  }, [handleErr])

  useEffect(() => {
    void loadJobs()
  }, [loadJobs])
  useEffect(() => {
    void loadStatus()
  }, [loadStatus])

  // 轮询条件：状态表有当前任务，或列表里存在 running 行（每日结算/缺口重试不写 current_job_type，
  // 只看状态表会让它们的「进行中」行永不自动翻成终态）。两者都消失即自动停。
  const polling = runningState?.current_job_type != null || rows.some((r) => r.status === 'running')
  useEffect(() => {
    if (!polling) return
    const t = setInterval(() => {
      void loadJobs()
      void loadStatus()
    }, 5000)
    return () => clearInterval(t)
  }, [polling, loadJobs, loadStatus])

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))

  // 横幅只在状态表报了当前任务时渲染（未知类型原样展示不崩）。
  const currentJob = runningState?.current_job_type ?? null
  let banner: string | null = null
  if (currentJob && runningState) {
    const label = BANNER_LABEL[currentJob] ?? currentJob
    const parts = [`正在执行：${label}`]
    if (runningState.job_completed_days != null && runningState.job_total_days != null) {
      const pct =
        runningState.job_total_days > 0
          ? Math.round((runningState.job_completed_days / runningState.job_total_days) * 100)
          : 0
      parts.push(`${runningState.job_completed_days}/${runningState.job_total_days} 日（${pct}%）`)
    }
    banner = parts.join(' ')
    if (runningState.job_from && runningState.job_to) {
      banner += `（${runningState.job_from} ~ ${runningState.job_to}）`
    }
  }

  return (
    <div className="card">
      <div className="row-between">
        <h2 style={{ margin: 0 }}>重建任务记录</h2>
        <button
          className="btn-ghost btn-sm"
          onClick={() => {
            void loadJobs()
            void loadStatus()
          }}
        >
          刷新
        </button>
      </div>

      {error && (
        <div className="alert alert-error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}

      {banner && (
        <div className="alert alert-info" style={{ marginTop: 12 }}>
          {banner}
        </div>
      )}

      {runningState?.bootstrap_status === 'blocked' && (
        <div className="alert alert-warn" style={{ marginTop: 12 }}>
          统计数据状态为 blocked，看板仍实时读取 Prometheus：
          {runningState.last_error ?? '成因见「数据看板」页的统计数据状态卡'}。
          任务行只反映采集层结果，可能与状态表口径不同（如断点续跑无缺口时任务记成功而状态表仍 blocked）。
        </div>
      )}

      <div className="row-between" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {TYPE_FILTERS.map((f) => (
            <button
              key={f.value || 'all'}
              className={typeF === f.value ? 'btn btn-sm' : 'btn-ghost btn-sm'}
              onClick={() => {
                setTypeF(f.value)
                setPage(1)
              }}
            >
              {f.label}
            </button>
          ))}
        </div>
        <select
          style={{ width: 'auto' }}
          value={statusF}
          onChange={(e) => {
            setStatusF(e.target.value as '' | JobStatus)
            setPage(1)
          }}
        >
          <option value="">全部</option>
          <option value="running">进行中</option>
          <option value="success">成功</option>
          <option value="partial">部分成功</option>
          <option value="failed">失败</option>
        </select>
      </div>

      {!loaded && !error ? (
        <div className="muted" style={{ marginTop: 12 }}>
          加载中…
        </div>
      ) : rows.length === 0 && !error ? (
        <div className="muted" style={{ marginTop: 12 }}>
          暂无任务记录。
        </div>
      ) : (
        <table style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th style={{ textAlign: 'left' }}>开始时间(UTC)</th>
              <th style={{ textAlign: 'left' }}>类型</th>
              <th style={{ textAlign: 'left' }}>触发者</th>
              <th style={{ textAlign: 'left' }}>区间</th>
              <th style={{ textAlign: 'left' }}>天数</th>
              <th style={{ textAlign: 'left' }}>成功·失败·过期</th>
              <th style={{ textAlign: 'left' }}>耗时</th>
              <th style={{ textAlign: 'left' }}>状态</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <FragmentRow
                key={r.id}
                row={r}
                expanded={expandedId === r.id}
                onToggle={() => setExpandedId(expandedId === r.id ? null : r.id)}
              />
            ))}
          </tbody>
        </table>
      )}

      <div className="row-between" style={{ marginTop: 12 }}>
        <span className="muted">
          第 {page} / {totalPages} 页・共 {total} 条
        </span>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            上一页
          </button>
          <button className="btn-ghost btn-sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
            下一页
          </button>
        </div>
      </div>
    </div>
  )
}

/** 单条任务行 + 可展开明细行（拆开是为让 map 里返回相邻两个 <tr> 而不引入数组片段）。 */
function FragmentRow({ row, expanded, onToggle }: { row: JobRow; expanded: boolean; onToggle: () => void }) {
  const detail = expanded ? parseDetail(row.detail) : null
  return (
    <>
      <tr onClick={onToggle} style={{ cursor: 'pointer' }}>
        <td>{fmtTime(row.started_at)}</td>
        <td>{TYPE_LABEL[row.job_type] ?? row.job_type}</td>
        <td>{row.actor}</td>
        <td>
          {row.from_date} ~ {row.to_date}
        </td>
        <td>{row.total_days}</td>
        <td>
          {row.succeeded}·{row.failed}·{row.unavailable}
        </td>
        <td>{fmtDuration(row.started_at, row.finished_at)}</td>
        <td>
          <span className={`badge ${STATUS_BADGE[row.status] ?? 'badge-pending'}`}>
            {STATUS_LABEL[row.status] ?? row.status}
          </span>
        </td>
      </tr>
      {expanded && (
        <tr>
          <td colSpan={8} style={{ background: '#fafbfc' }}>
            {row.error && (
              <div className="alert alert-error" style={{ marginTop: 0 }}>
                {row.error}
              </div>
            )}
            <div className="muted" style={{ marginTop: row.error ? 8 : 0 }}>
              结束时间：{fmtTime(row.finished_at)}
            </div>
            {detail && detail.failedDates.length > 0 && (
              <div className="muted" style={{ marginTop: 8 }}>
                失败日（共 {detail.failedTotal} 日）：{detail.failedDates.join('、')}
              </div>
            )}
            {detail && detail.unavailableDates.length > 0 && (
              <div className="muted" style={{ marginTop: 8 }}>
                上游过期日（共 {detail.unavailableTotal} 日）：{detail.unavailableDates.join('、')}
              </div>
            )}
            {detail && (detail.failedDates.length > 0 || detail.unavailableDates.length > 0) && (
              <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>
                注：上方清单为任务结束时按本次区间从台账重读的异常日快照（非逐日执行日志），各类最多展示 10
                日、超出以「共 N 日」计；「过期」列只统计本次采集判定的过期日，故清单中的过期日可能多于该列（每日结算/缺口重试恒记
                0）。
              </div>
            )}
            {row.job_type === 'manual' && (row.status === 'partial' || row.status === 'failed') && (
              <div className="muted" style={{ marginTop: 8, fontSize: 12 }}>
                注：手工重建异常中断时，「成功」计数取自采集进度，可能包含已处理的上游过期日（正常终态与其余类型的三列互斥，不重叠）。
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  )
}
