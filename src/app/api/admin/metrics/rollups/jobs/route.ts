/**
 * GET /api/admin/metrics/rollups/jobs
 * 任务历史查询（spec §5，管理页 /admin/rollups 数据源）：type/status 过滤 + page/pageSize 分页。
 * 薄适配层：只做鉴权、参数白名单校验与分页夹取，SQL 全部集中在 rollupJobs.repo；
 * items 原样返回 RollupJobRow（detail 保持 JSON 字符串，由 UI 展开时 parse），不做二次加工。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import type { RollupJobStatus, RollupJobType } from '@/lib/db/rollupJobs.repo'

// 依赖运行时 DB/config，禁止构建期静态预渲染（与其他运行时 GET 路由一致）。
export const dynamic = 'force-dynamic'

/** 过滤白名单：与 usage_rollup_jobs 的 CHECK 枚举逐字一致；非法值报 400 而非静默忽略（避免拼错参数看到空列表误判）。 */
const TYPES: readonly RollupJobType[] = ['bootstrap', 'scheduled', 'retry', 'manual']
const STATUSES: readonly RollupJobStatus[] = ['running', 'success', 'partial', 'failed']
const DEFAULT_PAGE_SIZE = 20
/** 单页上限：看板最多展示 100 行，防一次拉全表。 */
const MAX_PAGE_SIZE = 100

/** 解析正整数分页参数：缺省/空串返回 dflt；非整数或 <1 返回 null（路由据此 400）。 */
function parsePositiveInt(raw: string | null, dflt: number): number | null {
  if (raw == null || raw === '') return dflt
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) return null
  return n
}

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const sp = new URL(request.url).searchParams

  const type = sp.get('type')
  const status = sp.get('status')
  if (type != null && !TYPES.includes(type as RollupJobType)) {
    return NextResponse.json({ error: '非法 type' }, { status: 400 })
  }
  if (status != null && !STATUSES.includes(status as RollupJobStatus)) {
    return NextResponse.json({ error: '非法 status' }, { status: 400 })
  }
  const page = parsePositiveInt(sp.get('page'), 1)
  const requested = parsePositiveInt(sp.get('pageSize'), DEFAULT_PAGE_SIZE)
  if (page == null || requested == null) {
    return NextResponse.json({ error: 'page/pageSize 须为 ≥1 整数' }, { status: 400 })
  }
  const pageSize = Math.min(requested, MAX_PAGE_SIZE)

  const jobs = getDeps().rollupJobs
  const filter = {
    ...(type ? { type: type as RollupJobType } : {}),
    ...(status ? { status: status as RollupJobStatus } : {}),
  }
  return NextResponse.json({
    items: jobs.listJobs({ ...filter, limit: pageSize, offset: (page - 1) * pageSize }),
    total: jobs.countJobs(filter),
    page,
    pageSize, // 回传夹取后的生效值，UI 据此算总页数
  })
}
