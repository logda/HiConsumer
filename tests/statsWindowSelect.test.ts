import { describe, test, expect } from 'vitest'

import { parseCustomWindow } from '../src/app/components/StatsWindowSelect'

describe('parseCustomWindow', () => {
  test.each(['45', '1', '366', ' 30 '])('%s → Nd', (raw) => {
    expect(parseCustomWindow(raw)).toBe(`${raw.trim()}d`)
  })

  test.each(['', '0', '367', 'abc', '4.5', '-7'])('%s → null（不发起请求）', (raw) => {
    expect(parseCustomWindow(raw)).toBeNull()
  })
})
