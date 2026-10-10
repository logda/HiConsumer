/**
 * POST /api/admin/login — 管理员账号密码登录，成功签发 JWT（唯一免守卫的管理接口）。
 * body {username,password} → 200 {token} / 401。
 */
import { NextResponse } from 'next/server'
import { getDeps } from '@/lib/deps'
import { login } from '@/lib/services/authService'

export async function POST(request: Request): Promise<Response> {
  const deps = getDeps()
  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: 400 })
  }
  const username = typeof body.username === 'string' ? body.username : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const token = await login(username, password, {
    adminUsername: deps.config.adminUsername,
    adminPassword: deps.config.adminPassword,
    jwtSecret: deps.config.jwtSecret,
  })
  if (!token) return NextResponse.json({ error: 'invalid credentials' }, { status: 401 })
  return NextResponse.json({ token })
}
