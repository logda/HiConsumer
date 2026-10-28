/**
 * GET /api/systems — 公开「系统选择器」（方案§7）：申请人提交申请时选择归属的已有系统。
 * 仅返回可选系统的 {id, system_code, name, status}（status 即必要建档状态：pending 待确认 / active 已启用）；
 * 停用系统不可作为新增/续期归属，故排除；外部接入系统（origin='external'）为只读用量归属、不接受申请，同样排除。
 * 绝不公开凭证、负责人联系方式、完整权限或内部同步错误。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'

// 依赖运行时 DB/config，禁止构建期静态预渲染。
export const dynamic = 'force-dynamic'

export async function GET(): Promise<Response> {
  const deps = getDeps()
  const systems = deps.systems
    .list()
    .filter((s) => s.status !== 'disabled' && s.origin !== 'external')
    .map((s) => ({ id: s.id, system_code: s.system_code, name: s.name, status: s.status }))
  return NextResponse.json({ systems })
}
