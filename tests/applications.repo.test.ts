import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ApplicationsRepo, type NewApplication, type SystemSnapshot } from '../src/lib/db/applications.repo'

const snapshot: SystemSnapshot = {
  system_code: 'ORDER-HELPER',
  name: '订单助手',
  owner_empnos: ['E1'],
}

/** 建 FK 父系统，返回 repo、db、systemId 与构造 NewApplication 的工厂。 */
function setup(): { repo: ApplicationsRepo; db: DB; systemId: number; make: (o?: Partial<NewApplication>) => NewApplication } {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const systemId = systems.insert(
    { system_code: 'ORDER-HELPER', name: '订单助手', owner_name: '张三', owner_empno: 'E1' },
    't',
  )
  const make = (o: Partial<NewApplication> = {}): NewApplication => ({
    system_id: systemId,
    request_type: 'add',
    applicant_name: '张',
    applicant_empno: 'E1',
    scenario: '客服',
    remark: '',
    system_snapshot: snapshot,
    ...o,
  })
  return { repo: new ApplicationsRepo(db), db, systemId, make }
}

describe('ApplicationsRepo', () => {
  test('insert→getById 往返, system_snapshot JSON 还原, 默认 pending/applicant', () => {
    const { repo, make, systemId } = setup()
    const id = repo.insert(make(), '2026-10-10T00:00:00.000Z')
    const row = repo.getById(id)!
    expect(row.id).toBe(id)
    expect(row.system_id).toBe(systemId)
    expect(row.request_type).toBe('add')
    expect(row.status).toBe('pending')
    expect(row.initiated_by).toBe('applicant')
    expect(row.system_snapshot).toEqual(snapshot)
  })

  test('历史快照（含 owner_name/owner_empno、无 owner_empnos）hydrate 归一为 owner_empnos 数组', () => {
    const { repo, make } = setup()
    // v5 及更早的存量快照形状：姓名 + 单工号。构造绕过类型检查模拟历史行。
    const legacy = make({
      system_snapshot: {
        system_code: 'ORDER-HELPER',
        name: '订单助手',
        owner_name: '张三',
        owner_empno: 'E1',
      } as unknown as SystemSnapshot,
    })
    const id = repo.insert(legacy, 't')
    expect(repo.getById(id)!.system_snapshot).toEqual({
      system_code: 'ORDER-HELPER',
      name: '订单助手',
      owner_empnos: ['E1'],
    })
  })

  test('历史快照 owner_empno 为空串 → owner_empnos 归一为空数组（不产生幽灵负责人）', () => {
    const { repo, make } = setup()
    const legacy = make({
      system_snapshot: {
        system_code: 'ORDER-HELPER',
        name: '订单助手',
        owner_name: '张三',
        owner_empno: '',
      } as unknown as SystemSnapshot,
    })
    const id = repo.insert(legacy, 't')
    expect(repo.getById(id)!.system_snapshot.owner_empnos).toEqual([])
  })

  test('system_id FK: 引用不存在系统被外键拒绝', () => {
    const { repo, make } = setup()
    expect(() => repo.insert(make({ system_id: 999999 }), 't')).toThrow()
  })

  test('insert 可指定 request_type/initiated_by/revoke_reason', () => {
    const { repo, make } = setup()
    const id = repo.insert(
      make({ request_type: 'revoke', initiated_by: 'admin', revoke_reason: '紧急下线' }),
      't',
    )
    const row = repo.getById(id)!
    expect(row.request_type).toBe('revoke')
    expect(row.initiated_by).toBe('admin')
    expect(row.revoke_reason).toBe('紧急下线')
  })

  test('listPending 只返回 pending; setDecision 改状态', () => {
    const { repo, make } = setup()
    const id = repo.insert(make(), '2026-10-10T00:00:00.000Z')
    expect(repo.listPending()).toHaveLength(1)
    repo.setDecision(id, 'approved', { decidedBy: 'admin', decidedAt: '2026-10-10T01:00:00.000Z' })
    expect(repo.listPending()).toHaveLength(0)
    expect(repo.getById(id)!.status).toBe('approved')
    expect(repo.getById(id)!.decided_by).toBe('admin')
  })

  test('setDecision rejected 记录原因', () => {
    const { repo, make } = setup()
    const id = repo.insert(make(), 't')
    repo.setDecision(id, 'rejected', { decidedBy: 'admin', decidedAt: 't', rejectReason: '信息不全' })
    expect(repo.getById(id)!.reject_reason).toBe('信息不全')
  })

  test('listBySystem 按系统过滤且时间倒序', () => {
    const { repo, db, make } = setup()
    const systems = new SystemsRepo(db)
    const other = systems.insert({ system_code: 'OTHER', name: '别的', owner_name: 'a', owner_empno: 'b' }, 't')
    repo.insert(make({ applicant_name: 'A' }), '2026-10-01T00:00:00.000Z')
    repo.insert(make({ applicant_name: 'B' }), '2026-10-02T00:00:00.000Z')
    repo.insert(make({ system_id: other, applicant_name: 'C' }), '2026-10-03T00:00:00.000Z')
    const s1 = systems.getByCode('ORDER-HELPER')!.id
    expect(repo.listBySystem(s1).map((r) => r.applicant_name)).toEqual(['B', 'A'])
    expect(repo.listBySystem(other).map((r) => r.applicant_name)).toEqual(['C'])
  })
})

describe('ApplicationsRepo.listPage / countAll（公开看板）', () => {
  test('listPage 无筛选：按 created_at 倒序返回全部', () => {
    const { repo, make } = setup()
    repo.insert(make({ applicant_name: 'A' }), '2026-10-01T00:00:00.000Z')
    repo.insert(make({ applicant_name: 'B' }), '2026-10-02T00:00:00.000Z')
    repo.insert(make({ applicant_name: 'C' }), '2026-10-03T00:00:00.000Z')
    expect(repo.listPage({ limit: 10, offset: 0 }).map((r) => r.applicant_name)).toEqual(['C', 'B', 'A'])
  })

  test('listPage 按 status 过滤 + 分页切片', () => {
    const { repo, make } = setup()
    const a = repo.insert(make({ applicant_name: 'A' }), '2026-10-01T00:00:00.000Z')
    repo.insert(make({ applicant_name: 'B' }), '2026-10-02T00:00:00.000Z')
    repo.setDecision(a, 'approved', { decidedBy: 'admin', decidedAt: 't' })
    expect(repo.listPage({ status: 'approved', limit: 10, offset: 0 }).map((r) => r.applicant_name)).toEqual(['A'])
    expect(repo.listPage({ status: 'pending', limit: 10, offset: 0 }).map((r) => r.applicant_name)).toEqual(['B'])
  })

  test('countAll：总数与按状态计数', () => {
    const { repo, make } = setup()
    const a = repo.insert(make({ applicant_name: 'A' }), '2026-10-01T00:00:00.000Z')
    repo.insert(make({ applicant_name: 'B' }), '2026-10-02T00:00:00.000Z')
    repo.setDecision(a, 'rejected', { decidedBy: 'admin', decidedAt: 't', rejectReason: 'x' })
    expect(repo.countAll()).toBe(2)
    expect(repo.countAll('rejected')).toBe(1)
    expect(repo.countAll('pending')).toBe(1)
  })
})
