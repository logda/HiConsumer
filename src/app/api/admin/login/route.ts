/**
 * POST /api/admin/login — 管理员账号密码登录，成功签发 JWT（唯一免守卫的管理接口）。
 * body {username,password} → 200 {token} / 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { login } from '@/lib/services/authService'

/** 判断异常是否源于环境变量/配置缺失（loadConfig 抛出的必填校验错误）。 */
function isConfigError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /env var|环境变量|EXPIRY_SCAN_INTERVAL_MIN|Missing required/i.test(msg)
}

export async function POST(request: Request): Promise<Response> {
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const username = typeof body.username === 'string' ? body.username : ''
  const password = typeof body.password === 'string' ? body.password : ''
  try {
    const deps = getDeps()
    const token = await login(username, password, {
      adminUsername: deps.config.adminUsername,
      adminPassword: deps.config.adminPassword,
      jwtSecret: deps.config.jwtSecret,
    })
    if (!token) return NextResponse.json({ error: 'invalid credentials' }, { status: 401 })
    return NextResponse.json({ token })
  } catch (err) {
    // 打印真实错误，避免 getDeps()/loadConfig() 的配置异常被吞成无信息的 500
    console.error('[admin/login] 处理登录请求失败:', err)
    if (isConfigError(err)) {
      // 环境变量缺失/非法属于服务端未就绪，用 503 明确区分于客户端错误
      return NextResponse.json({ error: '服务器配置错误，请检查环境变量设置' }, { status: 503 })
    }
    return NextResponse.json({ error: 'internal error' }, { status: 500 })
  }
}
