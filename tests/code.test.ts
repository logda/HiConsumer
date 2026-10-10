import { describe, test, expect } from 'vitest'
import { generateApplyCode } from '../src/lib/code'

describe('generateApplyCode', () => {
  test('8 位, 仅无易混字符字母表, 有随机性', () => {
    const code = generateApplyCode()
    expect(code).toMatch(/^[A-Z2-9]{8}$/)
    expect(code).not.toMatch(/[0O1lI]/)
    const set = new Set(Array.from({ length: 50 }, () => generateApplyCode()))
    expect(set.size).toBeGreaterThan(40) // 极小概率碰撞容忍
  })
})
