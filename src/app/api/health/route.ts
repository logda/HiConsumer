/**
 * GET /api/health — 就绪/存活探针（无鉴权，与用户身份解耦）。
 * 仅验证依赖链可用（getDeps → loadConfig + openDb）；任何初始化失败 → 503。
 * 不透出任何业务数据（系统/申请/凭证一律不返回），探针响应体恒 { status: 'ok' }。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  try {
    getDeps()
    return NextResponse.json({ status: 'ok' })
  } catch (err) {
    console.error('[api] health check failed', err)
    return NextResponse.json({ status: 'error' }, { status: 503 })
  }
}
