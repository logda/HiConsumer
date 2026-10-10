/**
 * POST /api/applications — 申请人免登提交申请（薄适配：解析 body → 校验 → service → 响应）。
 * models 必须全部是 model_catalog 中 enabled 的 key，否则 400。成功返回 201 {applyCode}。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '../../../lib/deps'
import { computeExpiresAt } from '../../../lib/time'
import type { NewApplication, ValidityType } from '../../../lib/db/applications.repo'

/** 仅接受合法 YYYY-MM-DD（回环校验拒绝 2026-02-30 这类被 JS 归一化的伪日期）；返回 UTC 毫秒或 null。 */
function parseDateOnly(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null
  const t = Date.parse(`${s}T00:00:00Z`)
  if (Number.isNaN(t)) return null
  return new Date(t).toISOString().slice(0, 10) === s ? t : null
}

const MAX_LEN = { applicant_name: 100, applicant_empno: 100, business_system: 100, scenario: 2000 } as const

/** 校验请求体，返回 {ok:true, value} 或 {ok:false, error}。nowIso/tz 用于短期到期时刻的下界校验（C2）。 */
function validate(
  body: unknown,
  enabledModels: Set<string>,
  nowIso: string,
  tz: string,
): { ok: true; value: NewApplication } | { ok: false; error: string } {
  if (!body || typeof body !== 'object') return { ok: false, error: '请求体必须是 JSON 对象' }
  const b = body as Record<string, unknown>

  for (const f of ['applicant_name', 'applicant_empno', 'business_system', 'scenario'] as const) {
    if (typeof b[f] !== 'string' || (b[f] as string).trim() === '') return { ok: false, error: `${f} 必填且非空` }
    if ((b[f] as string).length > MAX_LEN[f]) return { ok: false, error: `${f} 过长（上限 ${MAX_LEN[f]} 字符）` }
  }
  if (!Array.isArray(b.models) || b.models.length === 0) return { ok: false, error: 'models 至少选择一个' }
  for (const m of b.models) {
    if (typeof m !== 'string' || !enabledModels.has(m)) return { ok: false, error: `未知或未启用的模型: ${String(m)}` }
  }
  if (typeof b.remark === 'string' && b.remark.length > 2000) return { ok: false, error: 'remark 过长（上限 2000 字符）' }
  const vt = b.validity_type
  if (vt !== 'long' && vt !== 'short') return { ok: false, error: 'validity_type 必须是 long 或 short' }
  if (vt === 'short') {
    if (typeof b.valid_from !== 'string' || typeof b.valid_to !== 'string') {
      return { ok: false, error: '短期申请必须提供 valid_from 与 valid_to' }
    }
    const from = parseDateOnly(b.valid_from)
    const to = parseDateOnly(b.valid_to)
    if (from === null || to === null) return { ok: false, error: 'valid_from/valid_to 必须是合法的 YYYY-MM-DD 日期' }
    if (to < from) return { ok: false, error: 'valid_to 不得早于 valid_from' }
    // 到期时刻（与签发同一 tz 数学）必须晚于当前：杜绝经正常 UI 签出「立刻被 Reaper 删除」的死 Key（C2）。
    const expiresAt = computeExpiresAt('short', b.valid_to as string, tz)
    if (expiresAt === null || new Date(expiresAt).getTime() <= new Date(nowIso).getTime()) {
      return { ok: false, error: 'valid_to 已过期，请选择今天或以后的日期' }
    }
  }

  return {
    ok: true,
    value: {
      applicant_name: (b.applicant_name as string).trim(),
      applicant_empno: (b.applicant_empno as string).trim(),
      business_system: (b.business_system as string).trim(),
      scenario: (b.scenario as string).trim(),
      models: b.models as string[],
      remark: typeof b.remark === 'string' ? b.remark : '',
      validity_type: vt as ValidityType,
      valid_from: vt === 'short' ? (b.valid_from as string) : null,
      valid_to: vt === 'short' ? (b.valid_to as string) : null,
    },
  }
}

export async function POST(request: Request): Promise<Response> {
  const deps = getDeps()
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }

  const enabledModels = new Set(deps.modelCatalog.listEnabled().map((m) => m.model_key))
  const result = validate(body, enabledModels, deps.clock(), deps.config.timezone)
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 })

  try {
    const { applyCode } = deps.applicationService.submit(result.value)
    return NextResponse.json({ applyCode }, { status: 201 })
  } catch (err) {
    console.error('[api] submit application failed', err)
    return NextResponse.json({ error: '提交失败，请稍后重试' }, { status: 500 })
  }
}
