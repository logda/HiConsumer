import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { SystemsRepo, type NewSystem } from '../src/lib/db/systems.repo'

function sample(over: Partial<NewSystem> = {}): NewSystem {
  return {
    system_code: 'ORDER-HELPER',
    name: '订单助手',
    owner_name: '张三',
    owner_empno: 'E1',
    ...over,
  }
}

describe('SystemsRepo', () => {
  test('insert→getById 往返, 默认 status=pending', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    const id = repo.insert(sample(), '2026-10-01T00:00:00.000Z')
    const row = repo.getById(id)!
    expect(row.id).toBe(id)
    expect(row.system_code).toBe('ORDER-HELPER')
    expect(row.status).toBe('pending')
    expect(row.origin).toBe('platform')
    expect(row.created_at).toBe('2026-10-01T00:00:00.000Z')
    expect(row.updated_at).toBe('2026-10-01T00:00:00.000Z')
  })

  test('insert 可显式指定 status', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    const id = repo.insert(sample({ system_code: 'A', status: 'active' }), 't')
    expect(repo.getById(id)!.status).toBe('active')
  })

  test('insert 可显式指定 origin=external（外部接入只读系统）', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    const id = repo.insert(sample({ system_code: 'EXT1', origin: 'external', status: 'active' }), 't')
    expect(repo.getById(id)!.origin).toBe('external')
  })

  test('getByCode 命中/未命中', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    repo.insert(sample({ system_code: 'X-1' }), 't')
    expect(repo.getByCode('X-1')).toBeDefined()
    expect(repo.getByCode('NOPE')).toBeUndefined()
  })

  test('system_code UNIQUE: 重复编码被拒绝', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    repo.insert(sample({ system_code: 'DUP' }), 't')
    expect(() => repo.insert(sample({ system_code: 'DUP', name: '另一个名字' }), 't2')).toThrow()
  })

  test('list 全量按 id 升序; 按 status 过滤', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    repo.insert(sample({ system_code: 'A', status: 'active' }), 't')
    repo.insert(sample({ system_code: 'B', status: 'pending' }), 't')
    repo.insert(sample({ system_code: 'C', status: 'active' }), 't')
    expect(repo.list().map((r) => r.system_code)).toEqual(['A', 'B', 'C'])
    expect(repo.list('active').map((r) => r.system_code)).toEqual(['A', 'C'])
    expect(repo.list('disabled')).toEqual([])
  })

  test('updateProfile 只改名称并刷新 updated_at, 编码/负责人列不经此修改（负责人已移交 SystemOwnersRepo）', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    const id = repo.insert(sample(), '2026-10-01T00:00:00.000Z')
    repo.updateProfile(id, { name: '订单助手Pro' }, '2026-10-02T00:00:00.000Z')
    const row = repo.getById(id)!
    expect(row.name).toBe('订单助手Pro')
    expect(row.owner_name).toBe('张三') // 负责人列不再可经此修改
    expect(row.system_code).toBe('ORDER-HELPER')
    expect(row.updated_at).toBe('2026-10-02T00:00:00.000Z')
  })

  test('setStatus 停用记录原因, 恢复清空原因', () => {
    const repo = new SystemsRepo(openDb(':memory:'))
    const id = repo.insert(sample({ status: 'active' }), 't')
    repo.setStatus(id, 'disabled', 't2', '合规整改')
    expect(repo.getById(id)!.status).toBe('disabled')
    expect(repo.getById(id)!.disabled_reason).toBe('合规整改')
    repo.setStatus(id, 'active', 't3')
    expect(repo.getById(id)!.status).toBe('active')
    expect(repo.getById(id)!.disabled_reason).toBeNull()
  })
})
