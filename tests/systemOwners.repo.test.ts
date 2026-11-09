import { describe, test, expect, beforeEach } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemOwnersRepo } from '../src/lib/db/systemOwners.repo'
import { SystemsRepo } from '../src/lib/db/systems.repo'

describe('SystemOwnersRepo', () => {
  let db: DB
  let repo: SystemOwnersRepo
  let systemId: number

  beforeEach(() => {
    db = openDb(':memory:')
    repo = new SystemOwnersRepo(db)
    systemId = new SystemsRepo(db).insert(
      { system_code: 'S1', name: '系统一', owner_name: '', owner_empno: 'E1' },
      't',
    )
  })

  test('add 后 listBySystem / listOwnedSystemIds / isOwner 可查（工号 trim 入库）', () => {
    repo.add(systemId, ' 20801 ', 't')
    repo.add(systemId, '20802', 't')
    expect(repo.listBySystem(systemId)).toEqual(['20801', '20802'])
    expect(repo.listOwnedSystemIds('20801')).toEqual([systemId])
    expect(repo.isOwner(systemId, '20801')).toBe(true)
  })

  test('add 重复工号 → 幂等无重复（UNIQUE 兜底）', () => {
    repo.add(systemId, '20801', 't')
    repo.add(systemId, '20801', 't')
    expect(repo.listBySystem(systemId)).toEqual(['20801'])
  })

  test('remove 删除指定工号，其他保留', () => {
    repo.add(systemId, '20801', 't')
    repo.add(systemId, '20802', 't')
    repo.remove(systemId, '20801')
    expect(repo.listBySystem(systemId)).toEqual(['20802'])
    expect(repo.isOwner(systemId, '20801')).toBe(false)
  })

  test('replaceAll 整体替换并去重', () => {
    repo.add(systemId, 'OLD', 't')
    repo.replaceAll(systemId, ['20801', '20802', '20801'], 't')
    expect(repo.listBySystem(systemId)).toEqual(['20801', '20802'])
  })

  test('isOwner 精确匹配：未录入工号 / 其他系统工号 false', () => {
    const other = new SystemsRepo(db).insert(
      { system_code: 'S2', name: '系统二', owner_name: '', owner_empno: '' },
      't',
    )
    repo.add(systemId, '20801', 't')
    expect(repo.isOwner(systemId, '99999')).toBe(false)
    expect(repo.isOwner(other, '20801')).toBe(false)
    expect(repo.isOwner(other, '')).toBe(false)
  })
})
