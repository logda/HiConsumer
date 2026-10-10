import { describe, test, expect } from 'vitest'
import { SignJWT } from 'jose'
import { login, verifyToken } from '../src/lib/services/authService'
import { requireAdmin } from '../src/lib/auth/guard'

const cfg = { adminUsername: 'a', adminPassword: 'b', jwtSecret: 's' }

describe('authService', () => {
  test('正确凭据→可验证的 JWT; 错误→null', async () => {
    const t = await login('a', 'b', cfg)
    expect(t).toBeTruthy()
    expect((await verifyToken(t!, 's'))!.sub).toBe('a')
    expect(await login('a', 'wrong', cfg)).toBeNull()
    expect(await login('nope', 'b', cfg)).toBeNull()
    expect(await verifyToken('garbage', 's')).toBeNull()
  })

  test('用错误 secret 验证 → null', async () => {
    const t = await login('a', 'b', cfg)
    expect(await verifyToken(t!, 'other-secret')).toBeNull()
  })

  test('已过期令牌 → null', async () => {
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('a')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(new TextEncoder().encode('s'))
    expect(await verifyToken(expired, 's')).toBeNull()
  })
})

describe('requireAdmin guard', () => {
  test('合法 Bearer → 返回 {sub}; 缺失/非法 → 401 Response', async () => {
    const t = await login('a', 'b', cfg)
    const ok = await requireAdmin(new Request('http://x/api', { headers: { Authorization: `Bearer ${t}` } }), 's')
    expect(ok).toEqual({ sub: 'a' })

    const noHeader = await requireAdmin(new Request('http://x/api'), 's')
    expect(noHeader).toBeInstanceOf(Response)
    expect((noHeader as Response).status).toBe(401)

    const bad = await requireAdmin(new Request('http://x/api', { headers: { Authorization: 'Bearer junk' } }), 's')
    expect((bad as Response).status).toBe(401)
  })
})
