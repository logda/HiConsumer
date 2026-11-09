/**
 * GET  /api/admin/systems?status= — 管理端系统列表（方案§7 系统管理入口）。
 * 返回完整 SystemRow（含负责人、状态、停用原因）；可选 status=pending|active|disabled 过滤。
 * 与公开 /api/systems 选择器不同：此接口经管理员守卫，透出联系人等内部资料。
 * POST /api/admin/systems — 管理端建档（新系统直接 active，不预建消费者）：
 * body {system_code, name, owner_empnos: string[]} → 201 {id}；编码重复/非法 → 400；未授权 → 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { admin } from '@/lib/auth/adminRoute'
import { newSystemSchema } from '@/lib/validation/applicationSchema'
import { isBusinessRuleError } from '@/lib/services/applicationService'
import type { SystemStatus } from '@/lib/db/systems.repo'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

const STATUSES = new Set<SystemStatus>(['pending', 'active', 'disabled'])

export async function GET(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  const raw = new URL(request.url).searchParams.get('status')
  if (raw !== null && !STATUSES.has(raw as SystemStatus)) {
    return NextResponse.json({ error: 'status 须为 pending|active|disabled' }, { status: 400 })
  }
  const systems = deps.systems.list(raw ? (raw as SystemStatus) : undefined)
  // 多负责人：每行附负责人工号数组（权威数据源 system_owners）；
  // 姓名退场：owner_name 列保留在库但不再透出（方案§6，全链路仅工号）。
  const rows = systems.map(({ owner_name: _ownerName, ...rest }) => ({
    ...rest,
    owner_empnos: deps.systemOwners.listBySystem(rest.id),
  }))
  return NextResponse.json({ systems: rows })
}

export async function POST(request: Request): Promise<Response> {
  const g = await admin(request)
  if (g instanceof Response) return g
  const deps = getDeps()

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const parsed = newSystemSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '建档资料不合法' }, { status: 400 })
  }
  try {
    const { id } = deps.applicationService.adminCreateSystem(parsed.data, g.admin)
    return NextResponse.json({ id }, { status: 201 })
  } catch (err) {
    // 业务规则冲突（编码已存在/非法编码）→ 400，透出可读原因。
    // 跨 webpack 层类身份会复制，须用 err.name 判定（isBusinessRuleError），不能 instanceof。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] admin create system failed', err)
    return NextResponse.json({ error: '建档失败，请稍后重试' }, { status: 500 })
  }
}
