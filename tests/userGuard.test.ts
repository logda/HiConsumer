import { describe, test, expect } from 'vitest'
import { requireUser } from '../src/lib/auth/userGuard'

const gw = { authMode: 'gateway' as const, devUserEmpno: '' }
const dev = { authMode: 'dev' as const, devUserEmpno: 'DEV001' }
const req = (headers: Record<string, string> = {}) =>
  new Request('http://x/api/me', { headers })

describe('requireUser', () => {
  test('gateway 有头 → 返回工号', () => {
    const r = requireUser(req({ 'X-Employeenum': '20801' }), gw)
    expect(r).toEqual({ empno: '20801' })
  })

  test('gateway 头带空格 → trim 后返回', () => {
    const r = requireUser(req({ 'X-Employeenum': ' 20801 ' }), gw)
    expect(r).toEqual({ empno: '20801' })
  })

  test('gateway 无头 / 空白头 → 401 Response（绝不放行）', () => {
    for (const r of [requireUser(req(), gw), requireUser(req({ 'X-Employeenum': ' ' }), gw)]) {
      expect(r).toBeInstanceOf(Response)
      expect((r as Response).status).toBe(401)
    }
  })

  test('dev 模式 → 返回模拟工号（不读请求头）', () => {
    expect(requireUser(req(), dev)).toEqual({ empno: 'DEV001' })
    expect(requireUser(req({ 'X-Employeenum': '20801' }), dev)).toEqual({ empno: 'DEV001' })
  })
})
