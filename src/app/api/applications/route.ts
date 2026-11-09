/**
 * POST /api/applications — 登录用户提交申请（薄适配：守卫 → 解析 body → 共享 Zod schema 校验 → 注入工号 → service → 响应）。
 *   申请人身份由统一应用网关注入（X-Employeenum，见 docs/统一应用网关说明文档.md）；无头请求 = 绕过网关直连 → 401。
 *   一张申请归属一个已有系统（system_id 必填）、一种 request_type、一组模型明细；只允许为本人负责的系统提交。
 *   服务端最终校验：新增/续期的到期日必须晚于当前（杜绝到期即被回收的死权限，C2）；模型可用性/负责人资格由 service 校验。
 *   成功返回 201 {id, systemId, systemStatus}；业务规则冲突 → 400。
 *
 * GET /api/applications — 「所有申请记录」看板（created_at 倒序 + 可选 status 过滤 + 分页）。
 *   对外仅列表级信息 + 系统编码/名称 + 明细摘要（模型与申请期限）；剔除审批内部字段
 *   （decided_by/decided_at/reject_reason、前后快照）与负责人联系方式，绝不含密钥。
 */
import { NextResponse } from 'next/server'
import { getDeps, type Deps } from '../../../lib/deps'
import { isBusinessRuleError } from '../../../lib/services/applicationService'
import { normalizeExpiry } from '../../../lib/services/identity'
import { submitApplicationSchema } from '../../../lib/validation/applicationSchema'
import { requireUser } from '../../../lib/auth/userGuard'
import type { ApplicationRow, ApplicationStatus } from '../../../lib/db/applications.repo'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  const deps = getDeps()
  // 网关身份守卫：无 X-Employeenum（gateway 模式）= 绕过网关直连，401。
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }

  const parsed = submitApplicationSchema.safeParse(body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return NextResponse.json({ error: issue?.message ?? '请求体校验失败' }, { status: 400 })
  }
  const input = parsed.data

  // 服务端最终校验（C2）：新增/续期的到期日必须晚于当前，否则签出即被 Reaper 回收。
  // 撤销不看期限（revoke 明细的 requested_expires_at 被忽略）。
  if (input.request_type !== 'revoke') {
    const now = deps.clock()
    for (const it of input.items) {
      if (it.requested_expires_at == null) continue
      const exp = normalizeExpiry(it.requested_expires_at, deps.config.timezone)
      if (exp !== null && new Date(exp).getTime() <= new Date(now).getTime()) {
        return NextResponse.json(
          { error: 'requested_expires_at 已过期，请选择今天以后的日期' },
          { status: 400 },
        )
      }
    }
  }

  try {
    // 工号由守卫注入（schema 已剥离子单提交的 applicant_* 字段，不可伪造他人身份）。
    const r = deps.applicationService.submit({ ...input, applicant_empno: user.empno })
    return NextResponse.json(
      { id: r.id, systemId: r.systemId, systemStatus: r.systemStatus },
      { status: 201 },
    )
  } catch (err) {
    // 业务规则冲突（重复系统编码、模型未启用/未绑定路由、系统已停用等）→ 400，透出可读原因。
    if (isBusinessRuleError(err)) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    console.error('[api] submit application failed', err)
    return NextResponse.json({ error: '提交失败，请稍后重试' }, { status: 500 })
  }
}

const ALLOWED_STATUS: readonly ApplicationStatus[] = ['pending', 'approved', 'rejected', 'cancelled']

/**
 * 公开看板对外行：列表级信息 + 系统编码/名称（取自提交快照，无需回表）+ 明细摘要（模型与申请期限）。
 * 剔除 decided_by/decided_at/reject_reason 与审批前后快照（管理员可见），不含负责人联系方式与任何密钥。
 */
function toPublicView(r: ApplicationRow, deps: Deps) {
  const items = deps.items.listByApplication(r.id).map((it) => {
    const m = deps.modelCatalog.getById(it.model_id)
    return {
      model_id: it.model_id,
      model_key: m?.model_key ?? null,
      display_name: m?.display_name ?? null,
      requested_expires_at: it.requested_expires_at,
    }
  })
  return {
    id: r.id,
    // 姓名退场：不透出 applicant_name，只用工号。
    applicant_empno: r.applicant_empno,
    request_type: r.request_type,
    status: r.status,
    scenario: r.scenario,
    remark: r.remark,
    created_at: r.created_at,
    system: {
      id: r.system_id,
      system_code: r.system_snapshot.system_code,
      name: r.system_snapshot.name,
    },
    items,
  }
}

/** 解析整数查询参：非法/缺省回退 def，再钳制到 [min,max]（避免 0 被 falsy 误伤）。 */
function parseIntParam(raw: string | null, def: number, min: number, max: number): number {
  const n = Number.parseInt(raw ?? '', 10)
  const v = Number.isNaN(n) ? def : n
  return Math.min(max, Math.max(min, v))
}

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  // 网关身份守卫：无 X-Employeenum（gateway 模式）= 绕过网关直连，401。
  const user = requireUser(request, deps.config)
  if (user instanceof Response) return user
  const sp = new URL(request.url).searchParams

  const rawStatus = (sp.get('status') ?? '').trim()
  let status: ApplicationStatus | undefined
  if (rawStatus && rawStatus !== 'all') {
    if (!ALLOWED_STATUS.includes(rawStatus as ApplicationStatus)) {
      return NextResponse.json({ error: 'status 非法' }, { status: 400 })
    }
    status = rawStatus as ApplicationStatus
  }

  const page = parseIntParam(sp.get('page'), 1, 1, 1_000_000)
  const pageSize = parseIntParam(sp.get('pageSize'), 20, 1, 100)
  const offset = (page - 1) * pageSize

  try {
    // 「我的」看板：自己提交的 ∪ 自己负责系统的（systemIds 为空 → 仅自己提交的）。
    const empno = user.empno
    const systemIds = deps.systemOwners.listOwnedSystemIds(empno)
    const rows = deps.applications.listPage({ status, limit: pageSize, offset, empno, systemIds })
    const total = deps.applications.countAll(status, { empno, systemIds })
    return NextResponse.json({ applications: rows.map((r) => toPublicView(r, deps)), total, page, pageSize })
  } catch (err) {
    console.error('[api] list applications failed', err)
    return NextResponse.json({ error: '查询失败，请稍后重试' }, { status: 500 })
  }
}
