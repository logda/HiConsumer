import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { ApplicationsRepo } from '../src/lib/db/applications.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { ApplicationService, InvalidStateError } from '../src/lib/services/applicationService'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const input: any = {
  applicant_name: '张',
  applicant_empno: 'E1',
  business_system: '订单助手',
  scenario: 's',
  models: ['qwen-turbo'],
  remark: '',
  validity_type: 'short',
  valid_from: '2026-10-10',
  valid_to: '2026-10-20',
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mk(issueImpl: any) {
  const db = openDb(':memory:')
  const cons = new ConsumersRepo(db)
  const svc = new ApplicationService({
    applications: new ApplicationsRepo(db),
    consumers: cons,
    audit: new AuditRepo(db),
    clock: () => '2026-10-10T00:00:00.000Z',
    codeGen: () => 'ABCD1234',
    tz: 'Asia/Shanghai',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    consumerService: { issue: issueImpl, revoke: async () => {}, renew: () => {}, expire: async () => {} } as any,
  })
  return { svc, db, cons }
}

describe('ApplicationService', () => {
  test('submit 落 pending 并返回 applyCode', () => {
    const { svc, db } = mk(async () => ({ credential: 'sk-x', consumerName: 'agent-7' }))
    const r = svc.submit(input)
    expect(r.applyCode).toBe('ABCD1234')
    expect(new ApplicationsRepo(db).getByCode('ABCD1234')!.status).toBe('pending')
  })

  test('approve 成功→approved, 返回明文一次', async () => {
    const { svc, db } = mk(async () => ({ credential: 'sk-plain', consumerName: 'agent-7' }))
    const { id } = svc.submit(input)
    const r = await svc.approve(id, 'admin')
    expect(r.credential).toBe('sk-plain')
    expect(new ApplicationsRepo(db).getById(id)!.status).toBe('approved')
  })

  test('approve 时 issue 抛错→保持 pending', async () => {
    const { svc, db } = mk(async () => {
      throw new Error('console down')
    })
    const { id } = svc.submit(input)
    await expect(svc.approve(id, 'admin')).rejects.toThrow('console down')
    expect(new ApplicationsRepo(db).getById(id)!.status).toBe('pending')
  })

  test('非 pending 再 approve 抛 InvalidStateError', async () => {
    const { svc } = mk(async () => ({ credential: 'sk-p', consumerName: 'n' }))
    const { id } = svc.submit(input)
    await svc.approve(id, 'admin')
    await expect(svc.approve(id, 'admin')).rejects.toBeInstanceOf(InvalidStateError)
  })

  test('reject 记录原因; 非 pending 再 reject 抛错', () => {
    const { svc, db } = mk(async () => ({ credential: 'sk-p', consumerName: 'n' }))
    const a = svc.submit(input)
    svc.reject(a.id, 'admin', '信息不全')
    expect(new ApplicationsRepo(db).getById(a.id)!.status).toBe('rejected')
    expect(new ApplicationsRepo(db).getById(a.id)!.reject_reason).toBe('信息不全')
    expect(() => svc.reject(a.id, 'admin', 'x')).toThrow(InvalidStateError)
  })

  test('cancel 凭 code 撤回 pending; 非 pending 再 cancel 抛错', () => {
    const { svc, db } = mk(async () => ({ credential: 'sk-p', consumerName: 'n' }))
    const { applyCode, id } = svc.submit(input)
    svc.cancel(applyCode)
    expect(new ApplicationsRepo(db).getById(id)!.status).toBe('cancelled')
    expect(() => svc.cancel(applyCode)).toThrow(InvalidStateError)
  })

  test('getStatus 不含明文, 含掩码', async () => {
    const { svc, cons, db } = mk(async (app: { id: number }) => {
      cons.insert({
        application_id: app.id,
        consumer_name: 'agent-7',
        credential_mask: 'sk-****1234',
        validity_type: 'short',
        status: 'active',
        issued_at: 't',
        expires_at: '2026-10-20T15:59:59.000Z',
        higress_synced: 1,
      })
      return { credential: 'sk-plain', consumerName: 'agent-7' }
    })
    const { applyCode } = svc.submit(input)
    const id = new ApplicationsRepo(db).getByCode(applyCode)!.id
    await svc.approve(id, 'admin')
    const st = svc.getStatus(applyCode)!
    expect(JSON.stringify(st)).not.toContain('sk-plain')
    expect(st.credential_mask).toBe('sk-****1234')
    expect(st.expires_at).toBe('2026-10-20T15:59:59.000Z')
    expect(st.status).toBe('approved')
    expect(st.consumer_status).toBe('active')
  })

  test('getStatus 未知 code → null', () => {
    const { svc } = mk(async () => ({ credential: 'sk-x', consumerName: 'n' }))
    expect(svc.getStatus('NOPE')).toBeNull()
  })
})
