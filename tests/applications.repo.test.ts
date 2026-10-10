import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { ApplicationsRepo, type NewApplication } from '../src/lib/db/applications.repo'

const sample: NewApplication = {
  applicant_name: '张',
  applicant_empno: 'E1',
  business_system: '订单助手',
  scenario: '客服',
  models: ['qwen-turbo', 'qwen-max'],
  remark: '',
  validity_type: 'short',
  valid_from: '2026-10-10',
  valid_to: '2026-10-20',
}

describe('ApplicationsRepo', () => {
  test('insert→getByCode 往返, models 数组还原', () => {
    const repo = new ApplicationsRepo(openDb(':memory:'))
    const id = repo.insert(sample, 'ABCD1234', '2026-10-10T00:00:00.000Z')
    const row = repo.getByCode('ABCD1234')!
    expect(row.id).toBe(id)
    expect(row.models).toEqual(['qwen-turbo', 'qwen-max'])
    expect(row.status).toBe('pending')
    expect(repo.getById(id)!.business_system).toBe('订单助手')
  })

  test('listPending 只返回 pending; setDecision 改状态', () => {
    const repo = new ApplicationsRepo(openDb(':memory:'))
    const id = repo.insert(sample, 'C1', '2026-10-10T00:00:00.000Z')
    expect(repo.listPending()).toHaveLength(1)
    repo.setDecision(id, 'approved', { decidedBy: 'admin', decidedAt: '2026-10-10T01:00:00.000Z' })
    expect(repo.listPending()).toHaveLength(0)
    const row = repo.getById(id)!
    expect(row.status).toBe('approved')
    expect(row.decided_by).toBe('admin')
  })

  test('setDecision rejected 记录原因', () => {
    const repo = new ApplicationsRepo(openDb(':memory:'))
    const id = repo.insert(sample, 'C2', '2026-10-10T00:00:00.000Z')
    repo.setDecision(id, 'rejected', { decidedBy: 'admin', decidedAt: 't', rejectReason: '信息不全' })
    expect(repo.getById(id)!.reject_reason).toBe('信息不全')
  })
})
