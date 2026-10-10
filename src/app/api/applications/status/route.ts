/**
 * GET /api/applications/status?code= — 申请人免登凭 apply_code 查状态。
 * 返回 ApplicationService.getStatus() 结果（绝不含明文 credential）；无 code→400，未找到→404。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '../../../../lib/deps'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const deps = getDeps()
  const code = new URL(request.url).searchParams.get('code')?.trim() ?? ''
  if (!code) return NextResponse.json({ error: 'code 必填' }, { status: 400 })

  try {
    const view = deps.applicationService.getStatus(code)
    if (!view) return NextResponse.json({ error: '未找到该申请' }, { status: 404 })
    return NextResponse.json(view)
  } catch (err) {
    console.error('[api] get status failed', err)
    return NextResponse.json({ error: '查询失败，请稍后重试' }, { status: 500 })
  }
}
