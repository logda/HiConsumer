import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { ApplicationsRepo } from '../src/lib/db/applications.repo'
import { ApplicationItemsRepo } from '../src/lib/db/applicationItems.repo'
import { GrantRepo } from '../src/lib/db/grants.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import { SystemOwnersRepo } from '../src/lib/db/systemOwners.repo'
import { SystemRequestsRepo } from '../src/lib/db/systemRequests.repo'
import {
  ApplicationService,
  InvalidStateError,
  BusinessRuleError,
  isInvalidStateError,
  isBusinessRuleError,
  normalizeSystemCode,
  type SubmitInput,
} from '../src/lib/services/applicationService'
import { grantPresence } from '../src/lib/services/routeGrantService'

const TZ = 'Asia/Shanghai'
const NOW = '2026-10-10T00:00:00.000Z'

interface Ctx {
  svc: ApplicationService
  db: DB
  systems: SystemsRepo
  consumers: ConsumersRepo
  applications: ApplicationsRepo
  items: ApplicationItemsRepo
  grants: GrantRepo
  models: ModelCatalogRepo
  audit: AuditRepo
  systemOwners: SystemOwnersRepo
  systemRequests: SystemRequestsRepo
  syncCalls: string[]
  turbo: number
  max: number
  noroute: number
}

function mk(syncImpl: (actor: string) => Promise<void> = async () => {}): Ctx {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const consumers = new ConsumersRepo(db)
  const applications = new ApplicationsRepo(db)
  const items = new ApplicationItemsRepo(db)
  const grants = new GrantRepo(db)
  const models = new ModelCatalogRepo(db)
  const audit = new AuditRepo(db)
  const systemOwners = new SystemOwnersRepo(db)
  const systemRequests = new SystemRequestsRepo(db)
  models.upsert({ model_key: 'qwen-turbo', display_name: 'Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, NOW)
  models.upsert({ model_key: 'qwen-max', display_name: 'Max', route_name: 'r-max', enabled: 1, sort_order: 2 }, NOW)
  models.upsert({ model_key: 'no-route', display_name: 'NoRoute', route_name: null, enabled: 1, sort_order: 3 }, NOW)
  const syncCalls: string[] = []
  const svc = new ApplicationService({
    db,
    systems,
    consumers,
    applications,
    items,
    grants,
    modelCatalog: models,
    audit,
    systemOwners,
    systemRequests,
    sync: {
      trigger: async (actor: string) => {
        syncCalls.push(actor)
        await syncImpl(actor)
      },
    },
    clock: () => NOW,
    tz: TZ,
    genCredential: () => 'sk-DETERMINISTIC-KEY-0001',
  })
  return {
    svc, db, systems, consumers, applications, items, grants, models, audit, systemOwners, systemRequests, syncCalls,
    turbo: models.getByKey('qwen-turbo')!.id,
    max: models.getByKey('qwen-max')!.id,
    noroute: models.getByKey('no-route')!.id,
  }
}

function seedSystem(c: Ctx, code = 'ORDER-HELPER'): number {
  return c.svc.adminCreateSystem({ system_code: code, name: '订单助手', owner_empnos: ['E1'] }, 'root').id
}
function submitInput(system_id: number, over: Partial<SubmitInput> = {}): SubmitInput {
  return {
    system_id,
    request_type: 'add',
    applicant_empno: 'E1',
    scenario: '客服',
    remark: '',
    items: [{ model_id: 1, requested_expires_at: '2026-12-31' }],
    ...over,
  }
}

describe('ApplicationService.submit', () => {
  test('已有系统提交: 懒预留 reserved 消费者 + 申请 + 明细', () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo, requested_expires_at: '2026-12-31' }] }))
    expect(r.systemStatus).toBe('active')
    const sys = c.systems.getById(r.systemId)!
    expect(sys.status).toBe('active')
    expect(sys.system_code).toBe('ORDER-HELPER')
    const consumer = c.consumers.getBySystemId(r.systemId)!
    expect(consumer.status).toBe('reserved')
    expect(consumer.credential).toBeNull()
    expect(consumer.consumer_name).toBe('agent-order-helper')
    const app = c.applications.getById(r.id)!
    expect(app.status).toBe('pending')
    // Task 4：快照退姓名，负责人用工号数组。
    expect(app.system_snapshot).toEqual({ system_code: 'ORDER-HELPER', name: '订单助手', owner_empnos: ['E1'] })
    const its = c.items.listByApplication(r.id)
    expect(its).toHaveLength(1)
    expect(its[0].model_id).toBe(c.turbo)
    expect(its[0].requested_expires_at).toBe('2026-12-31T15:59:59.000Z') // tz 归一化到 UTC
  })

  test('已有系统再次提交: 复用同一消费者, 不新建', () => {
    const c = mk()
    const sid = seedSystem(c)
    const first = c.svc.submit(submitInput(sid))
    const second = c.svc.submit(submitInput(sid, { items: [{ model_id: c.max }] }))
    expect(second.systemId).toBe(first.systemId)
    expect(c.consumers.listAll()).toHaveLength(1) // 仍只有一个消费者
  })

  test('同一申请重复模型 → BusinessRuleError', () => {
    const c = mk()
    const sid = seedSystem(c)
    expect(() =>
      c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }, { model_id: c.turbo }] })),
    ).toThrow(BusinessRuleError)
  })

  test('空明细 → BusinessRuleError', () => {
    const c = mk()
    const sid = seedSystem(c)
    expect(() => c.svc.submit(submitInput(sid, { items: [] }))).toThrow(BusinessRuleError)
  })

  test('新增/续期: 模型未绑定路由被拒; 撤销: 不要求路由', () => {
    const c = mk()
    const sid = seedSystem(c)
    expect(() => c.svc.submit(submitInput(sid, { items: [{ model_id: c.noroute }] }))).toThrow(BusinessRuleError)
    // 先提交一个合法申请，再验证撤销同一未绑定路由模型不报错（模型存在即可）
    c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    expect(() =>
      c.svc.submit(submitInput(sid, { request_type: 'revoke', items: [{ model_id: c.noroute }] })),
    ).not.toThrow()
  })

  test('停用系统禁止提交新增; 允许撤销', () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid))
    c.systems.setStatus(r.systemId, 'disabled', NOW, '整改')
    expect(() => c.svc.submit(submitInput(sid, { items: [{ model_id: c.max }] }))).toThrow(BusinessRuleError)
    expect(() =>
      c.svc.submit(submitInput(sid, { request_type: 'revoke', items: [{ model_id: c.turbo }] })),
    ).not.toThrow()
  })

  test('非负责人提交 → BusinessRuleError("只有系统负责人可提交申请")', () => {
    const c = mk()
    const sid = seedSystem(c) // 负责人 ['E1']
    expect(() => c.svc.submit(submitInput(sid, { applicant_empno: '99999' }))).toThrow(
      '只有系统负责人可提交申请',
    )
  })

  test('负责人提交: 快照含 owner_empnos 数组、applicant_name 落空串、审计 actor=工号', () => {
    const c = mk()
    const { id } = c.svc.adminCreateSystem(
      { system_code: 'MULTI-SUBMIT', name: '多负责人提交', owner_empnos: ['20801', '20802'] },
      'root',
    )
    const r = c.svc.submit(
      submitInput(id, { applicant_empno: '20801', items: [{ model_id: c.turbo }] }),
    )
    const app = c.applications.getById(r.id)!
    expect(app.system_snapshot).toEqual({
      system_code: 'MULTI-SUBMIT',
      name: '多负责人提交',
      owner_empnos: ['20801', '20802'],
    })
    expect(app.applicant_name).toBe('')
    expect(app.applicant_empno).toBe('20801')
    const submits = c.audit.listFor('application', r.id).filter((a) => a.action === 'submit')
    expect(submits).toHaveLength(1)
    expect(submits[0].actor).toBe('20801')
  })

  test('入参多余 applicant_name 字段（类型已删）被忽略不报错（防御旧客户端）', () => {
    const c = mk()
    const sid = seedSystem(c)
    const legacy = { ...submitInput(sid, { items: [{ model_id: c.turbo }] }), applicant_name: '遗留字段' } as any
    expect(() => c.svc.submit(legacy)).not.toThrow()
  })
})

describe('ApplicationService.approve', () => {
  test('首次批准新增: 消费者开通生成 Key, 权限 active, 明细写前后快照, 触发同步', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo, requested_expires_at: '2026-12-31' }] }))
    const res = await c.svc.approve(r.id, 'admin')
    expect(res.firstActivated).toBe(true)
    expect(res.syncPending).toBe(true)
    expect(res.consumerName).toBe('agent-order-helper')
    expect(c.systems.getById(r.systemId)!.status).toBe('active')
    const consumer = c.consumers.getBySystemId(r.systemId)!
    expect(consumer.status).toBe('active')
    expect(consumer.credential).toBe('sk-DETERMINISTIC-KEY-0001')
    expect(consumer.credential_mask).toBe('sk-****0001')
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.status).toBe('active')
    expect(g.version).toBe(1)
    expect(g.sync_state).toBe('pending')
    const item = c.items.listByApplication(r.id)[0]
    expect(item.before_snapshot).toBeNull()
    expect(item.after_snapshot).toEqual({ status: 'active', expires_at: g.expires_at, version: 1 })
    expect(item.grant_version).toBe(1)
    expect(c.applications.getById(r.id)!.status).toBe('approved')
    expect(c.syncCalls).toEqual(['admin'])
  })

  test('approve 响应不含明文 Key', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    const res = await c.svc.approve(r.id, 'admin')
    expect(JSON.stringify(res)).not.toContain('sk-DETERMINISTIC-KEY-0001')
  })

  test('第二次申请(续期)批准: 不重新开通, Key 不变, 权限 version+1', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo, requested_expires_at: '2026-12-31' }] }))
    await c.svc.approve(r1.id, 'admin')
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    const r2 = c.svc.submit(submitInput(r1.systemId, { request_type: 'renew', items: [{ model_id: c.turbo, requested_expires_at: '2027-06-30' }] }))
    const res2 = await c.svc.approve(r2.id, 'admin')
    expect(res2.firstActivated).toBe(false)
    expect(c.consumers.getBySystemId(r1.systemId)!.credential).toBe('sk-DETERMINISTIC-KEY-0001')
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.version).toBe(2)
    expect(g.status).toBe('active')
  })

  test('新增遇已存在有效权限 → BusinessRuleError 且整单回滚(申请仍 pending, 无新权限)', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    const r2 = c.svc.submit(submitInput(r1.systemId, { request_type: 'add', items: [{ model_id: c.turbo }] }))
    await expect(c.svc.approve(r2.id, 'admin')).rejects.toThrow(BusinessRuleError)
    expect(c.applications.getById(r2.id)!.status).toBe('pending')
  })

  test('多模型整单冲突: 一项非法 → 全部回滚, 不产生部分权限', async () => {
    const c = mk()
    const sid = seedSystem(c)
    // turbo 先建有效权限
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    // 新单同时申请 max(可新增) 与 turbo(已有效 → 冲突)
    const r2 = c.svc.submit(submitInput(r1.systemId, { request_type: 'add', items: [{ model_id: c.max }, { model_id: c.turbo }] }))
    await expect(c.svc.approve(r2.id, 'admin')).rejects.toThrow(BusinessRuleError)
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.max)).toBeUndefined() // max 未残留
    expect(c.applications.getById(r2.id)!.status).toBe('pending')
  })

  test('续期: 缩短到期被拒; 长期权限续期被拒; 转长期允许', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo, requested_expires_at: '2026-12-31' }] }))
    await c.svc.approve(r1.id, 'admin')
    const sysId = r1.systemId
    // 缩短
    const shorter = c.svc.submit(submitInput(sysId, { request_type: 'renew', items: [{ model_id: c.turbo, requested_expires_at: '2026-11-01' }] }))
    await expect(c.svc.approve(shorter.id, 'admin')).rejects.toThrow(BusinessRuleError)
    // 转长期(null)允许
    const toLong = c.svc.submit(submitInput(sysId, { request_type: 'renew', items: [{ model_id: c.turbo, requested_expires_at: null }] }))
    await expect(c.svc.approve(toLong.id, 'admin')).resolves.toBeDefined()
    const consumer = c.consumers.getBySystemId(sysId)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)!.expires_at).toBeNull()
    // 长期再续期被拒
    const renewLong = c.svc.submit(submitInput(sysId, { request_type: 'renew', items: [{ model_id: c.turbo, requested_expires_at: '2028-01-01' }] }))
    await expect(c.svc.approve(renewLong.id, 'admin')).rejects.toThrow(BusinessRuleError)
  })

  test('撤销: active → revoked, 明细写快照, 触发同步', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    const r2 = c.svc.submit(submitInput(r1.systemId, { request_type: 'revoke', items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r2.id, 'admin')
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.status).toBe('revoked')
    const item = c.items.listByApplication(r2.id)[0]
    expect(item.before_snapshot?.status).toBe('active')
    expect(item.after_snapshot?.status).toBe('revoked')
  })

  test('非 pending 再 approve → InvalidStateError', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r.id, 'admin')
    await expect(c.svc.approve(r.id, 'admin')).rejects.toBeInstanceOf(InvalidStateError)
  })

  test('approve 后 sync.trigger 报错不阻塞(仍 approved + 审计 sync_failed)', async () => {
    const c = mk(async () => {
      throw new Error('sync boom')
    })
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await expect(c.svc.approve(r.id, 'admin')).resolves.toBeDefined()
    expect(c.applications.getById(r.id)!.status).toBe('approved')
    const consumer = c.consumers.getBySystemId(r.systemId)!
    expect(c.audit.listFor('application', r.id).some((a) => a.action === 'sync_failed')).toBe(true)
    expect(consumer).toBeDefined()
  })
})

describe('ApplicationService.reject', () => {
  test('pending → rejected 记录原因; 非 pending 再 reject 抛 InvalidStateError', () => {
    const c = mk()
    const sid = seedSystem(c)
    const r = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    c.svc.reject(r.id, 'admin', '信息不全')
    expect(c.applications.getById(r.id)!.status).toBe('rejected')
    expect(c.applications.getById(r.id)!.reject_reason).toBe('信息不全')
    expect(() => c.svc.reject(r.id, 'admin', 'x')).toThrow(InvalidStateError)
  })
})

describe('ApplicationService.adminRevoke', () => {
  test('紧急撤销: 生成 admin 发起已通过撤销单 + 撤销权限 + 触发同步', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    const before = c.syncCalls.length
    const res = await c.svc.adminRevoke({ systemId: r1.systemId, model_id: c.turbo, reason: '疑似滥用', admin: 'root' })
    const app = c.applications.getById(res.applicationId)!
    expect(app.request_type).toBe('revoke')
    expect(app.initiated_by).toBe('admin')
    expect(app.status).toBe('approved')
    expect(app.revoke_reason).toBe('疑似滥用')
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)!.status).toBe('revoked')
    expect(c.syncCalls.length).toBe(before + 1)
  })

  test('对无有效权限的模型紧急撤销 → BusinessRuleError', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    await expect(c.svc.adminRevoke({ systemId: r1.systemId, model_id: c.max, reason: 'x', admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
})

describe('ApplicationService.disableSystem / restoreSystem', () => {
  test('停用: 系统 disabled + 消费者 revoked + 触发同步; 权限行保留', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    await c.svc.disableSystem(r1.systemId, 'admin', '合规整改')
    expect(c.systems.getById(r1.systemId)!.status).toBe('disabled')
    expect(c.systems.getById(r1.systemId)!.disabled_reason).toBe('合规整改')
    expect(c.consumers.getBySystemId(r1.systemId)!.status).toBe('revoked')
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)!.status).toBe('active') // 业务权限保留
  })

  test('停用必须填原因', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    await expect(c.svc.disableSystem(r1.systemId, 'admin', '  ')).rejects.toThrow(BusinessRuleError)
  })

  test('恢复: 系统 active + 消费者复用原身份 reactivate(原 Key 不变)', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    await c.svc.disableSystem(r1.systemId, 'admin', 'x')
    await c.svc.restoreSystem(r1.systemId, 'admin')
    expect(c.systems.getById(r1.systemId)!.status).toBe('active')
    const consumer = c.consumers.getBySystemId(r1.systemId)!
    expect(consumer.status).toBe('active')
    expect(consumer.credential).toBe('sk-DETERMINISTIC-KEY-0001') // 复用原 Key
  })

  test('恢复非停用系统 → InvalidStateError', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    await expect(c.svc.restoreSystem(r1.systemId, 'admin')).rejects.toThrow(InvalidStateError)
  })
})

describe('normalizeSystemCode', () => {
  test('去空格 + 大写; 非法字符被拒', () => {
    expect(normalizeSystemCode('  order-helper ')).toBe('ORDER-HELPER')
    expect(normalizeSystemCode('sys_1.2')).toBe('SYS_1.2')
    expect(() => normalizeSystemCode('订单助手')).toThrow(BusinessRuleError)
    expect(() => normalizeSystemCode('')).toThrow(BusinessRuleError)
  })
})

// 跨 webpack 层（instrument vs rsc）时错误类会被复制成两份类身份，instanceof 失效，
// 导致路由把承诺的 400/409 退化成 500。守卫须靠稳定的 err.name 判定，而非 instanceof。
describe('错误类型守卫（跨模块身份稳健）', () => {
  // 模拟来自另一份模块拷贝的错误：name 匹配但并非本模块类的实例。
  const foreignBusiness = Object.assign(new Error('停用系统必须填写原因'), { name: 'BusinessRuleError' })
  const foreignInvalidState = Object.assign(new Error('system 1 已停用'), { name: 'InvalidStateError' })

  test('识别本模块真实实例', () => {
    expect(isBusinessRuleError(new BusinessRuleError('x'))).toBe(true)
    expect(isInvalidStateError(new InvalidStateError('x'))).toBe(true)
  })

  test('识别 name 匹配的跨模块错误（instanceof 会漏判）', () => {
    expect(foreignBusiness).not.toBeInstanceOf(BusinessRuleError)
    expect(isBusinessRuleError(foreignBusiness)).toBe(true)
    expect(foreignInvalidState).not.toBeInstanceOf(InvalidStateError)
    expect(isInvalidStateError(foreignInvalidState)).toBe(true)
  })

  test('不误判其它错误与非错误值', () => {
    expect(isBusinessRuleError(new Error('plain'))).toBe(false)
    expect(isInvalidStateError(new Error('plain'))).toBe(false)
    expect(isBusinessRuleError(foreignInvalidState)).toBe(false)
    expect(isInvalidStateError(foreignBusiness)).toBe(false)
    expect(isBusinessRuleError(null)).toBe(false)
    expect(isInvalidStateError(undefined)).toBe(false)
    expect(isBusinessRuleError('BusinessRuleError')).toBe(false)
  })
})

describe('ApplicationService.adminCreateSystem', () => {
  test('建 active 系统 + 审计, 不预建消费者, 编码归一化', () => {
    const c = mk()
    const r = c.svc.adminCreateSystem({ system_code: ' order-helper ', name: '订单助手', owner_empnos: ['E1'] }, 'root')
    const sys = c.systems.getById(r.id)!
    expect(sys.status).toBe('active')
    expect(sys.system_code).toBe('ORDER-HELPER')
    expect(c.consumers.getBySystemId(r.id)).toBeUndefined()
    expect(c.audit.listFor('system', r.id).some((a) => a.action === 'create_system')).toBe(true)
  })
  test('重复编码(大小写归一后) → BusinessRuleError', () => {
    const c = mk()
    c.svc.adminCreateSystem({ system_code: 'DUP', name: 'x', owner_empnos: ['z'] }, 'root')
    expect(() => c.svc.adminCreateSystem({ system_code: 'dup', name: 'x2', owner_empnos: ['z'] }, 'root')).toThrow(BusinessRuleError)
  })
  test('非法编码 → BusinessRuleError', () => {
    const c = mk()
    expect(() => c.svc.adminCreateSystem({ system_code: '订单', name: 'x', owner_empnos: ['z'] }, 'root')).toThrow(BusinessRuleError)
  })
  test('多负责人: system_owners 落全量, business_systems.owner_name 为空串/首工号', () => {
    const c = mk()
    const { id } = c.svc.adminCreateSystem({ system_code: 'MULTI', name: '多负责人系统', owner_empnos: ['20801', '20802'] }, 'root')
    expect(c.systemOwners.listBySystem(id)).toEqual(['20801', '20802'])
    const sys = c.systems.getById(id)!
    expect(sys.owner_name).toBe('')
    expect(sys.owner_empno).toBe('20801')
  })
})

describe('ApplicationService.updateSystemProfile', () => {
  test('改名 + 换负责人数组（整体替换）+ 审计落库', () => {
    const c = mk()
    const sid = seedSystem(c)
    c.svc.updateSystemProfile(sid, { name: '订单助手Pro', owner_empnos: ['20801', '20802'] }, 'root')
    expect(c.systems.getById(sid)!.name).toBe('订单助手Pro')
    expect(c.systemOwners.listBySystem(sid)).toEqual(['20801', '20802'])
    const audits = c.audit.listFor('system', sid)
    expect(audits.some((a) => a.action === 'update_system')).toBe(true)
    expect(audits.find((a) => a.action === 'update_system')!.actor).toBe('root')
  })
  test('只改名: 未传 owner_empnos 时负责人集合保持不变', () => {
    const c = mk()
    const sid = seedSystem(c)
    c.svc.updateSystemProfile(sid, { name: '仅改名' }, 'root')
    expect(c.systems.getById(sid)!.name).toBe('仅改名')
    expect(c.systemOwners.listBySystem(sid)).toEqual(['E1'])
  })
  test('系统不存在 → BusinessRuleError', () => {
    const c = mk()
    expect(() => c.svc.updateSystemProfile(999999, { name: 'x' }, 'root')).toThrow(BusinessRuleError)
  })
})

describe('ApplicationService.adminUpsertGrant', () => {
  test('无消费者的 active 系统直接授权: 懒开通生成 Key + grant active + admin add 单', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'ORDER-HELPER', name: '订单助手', owner_empnos: ['E1'] }, 'root')
    const res = await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    expect(res.firstActivated).toBe(true)
    const consumer = c.consumers.getBySystemId(sid.id)!
    expect(consumer.status).toBe('active')
    expect(consumer.credential).toBe('sk-DETERMINISTIC-KEY-0001')
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.status).toBe('active')
    const app = c.applications.getById(res.applicationId)!
    expect(app.initiated_by).toBe('admin'); expect(app.status).toBe('approved'); expect(app.request_type).toBe('add')
    expect(c.items.listByApplication(res.applicationId)[0].before_snapshot).toBeNull()
  })
  test('对已有 active 权限改期(缩短也允许): request_type=renew, version+1, 前快照 active', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S1', name: 'n', owner_empnos: ['e'] }, 'root')
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    const res = await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-11-01', admin: 'root' })
    const consumer = c.consumers.getBySystemId(sid.id)!
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    expect(g.version).toBe(2)
    expect(g.expires_at).toBe('2026-11-01T15:59:59.000Z')
    const app = c.applications.getById(res.applicationId)!
    expect(app.request_type).toBe('renew')
    expect(c.items.listByApplication(res.applicationId)[0].before_snapshot?.status).toBe('active')
  })
  test('转长期(null): expires_at 置空', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S2', name: 'n', owner_empnos: ['e'] }, 'root')
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    await c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: null, admin: 'root' })
    const consumer = c.consumers.getBySystemId(sid.id)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)!.expires_at).toBeNull()
  })
  test('停用系统授权 → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S3', name: 'n', owner_empnos: ['e'] }, 'root')
    c.systems.setStatus(sid.id, 'disabled', NOW, 'x')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
  test('过期到期日(<=now) → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S4', name: 'n', owner_empnos: ['e'] }, 'root')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.turbo, requested_expires_at: '2020-01-01', admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
  test('模型未绑定路由 → BusinessRuleError', async () => {
    const c = mk()
    const sid = c.svc.adminCreateSystem({ system_code: 'S5', name: 'n', owner_empnos: ['e'] }, 'root')
    await expect(c.svc.adminUpsertGrant({ systemId: sid.id, model_id: c.noroute, admin: 'root' })).rejects.toThrow(BusinessRuleError)
  })
  test('pending 系统手动授权: 提升为 active(对齐 approve, 避免 grantPresence 判 absent 的死授权)', async () => {
    const c = mk()
    // systems.insert 默认 status='pending'(systems.repo: s.status ?? 'pending')
    const sid = c.systems.insert({ system_code: 'PEND', name: 'n', owner_name: 'o', owner_empno: 'e' }, NOW)
    expect(c.systems.getById(sid)!.status).toBe('pending')
    const res = await c.svc.adminUpsertGrant({ systemId: sid, model_id: c.turbo, requested_expires_at: '2026-12-31', admin: 'root' })
    expect(res.firstActivated).toBe(true)
    // 系统被提升为 active：否则 grantPresence 会因 system.status!=='active' 判 absent → 网关拒绝的死授权
    expect(c.systems.getById(sid)!.status).toBe('active')
    const consumer = c.consumers.getBySystemId(sid)!
    const g = c.grants.getByConsumerAndModel(consumer.id, c.turbo)!
    // 端到端断言: 身份同步后该行期望态为 present(系统 active + 消费者 active/synced + 未到期)
    expect(
      grantPresence(g, { status: consumer.status, sync_state: 'synced' }, { status: c.systems.getById(sid)!.status }, NOW),
    ).toBe('present')
  })
})

describe('ApplicationService.importExternalConsumer 与外部系统只读守卫', () => {
  const EXT = { consumer_name: 'ext-agent', system_code: ' ext1 ', name: '外部系统', owner_empnos: ['E1'] }

  test('导入成功: 系统 external/active + 消费者 external/active/synced/无凭证 + 审计, 不触发同步', () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    const sys = c.systems.getById(id)!
    expect(sys.origin).toBe('external')
    expect(sys.status).toBe('active')
    expect(sys.system_code).toBe('EXT1') // 归一化：去空格 + 大写
    const consumer = c.consumers.getBySystemId(id)!
    expect(consumer.origin).toBe('external')
    expect(consumer.status).toBe('active')
    expect(consumer.consumer_name).toBe('ext-agent') // Higress 原名，不套 agent-<slug>
    expect(consumer.credential).toBeNull()
    expect(consumer.credential_mask).toBeNull()
    expect(consumer.sync_state).toBe('synced')
    expect(consumer.desired_version).toBe(0)
    expect(consumer.synced_version).toBe(0)
    expect(c.audit.listFor('system', id).some((a) => a.action === 'import_external_consumer')).toBe(true)
    expect(c.syncCalls).toHaveLength(0)
  })

  test('多负责人导入: system_owners 落全量, owner_name 为空串/首工号', () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(
      { consumer_name: 'ext-multi', system_code: 'EXTM', name: '外部多负责人', owner_empnos: ['20801', '20802'] },
      'admin',
    )
    expect(c.systemOwners.listBySystem(id)).toEqual(['20801', '20802'])
    const sys = c.systems.getById(id)!
    expect(sys.owner_name).toBe('')
    expect(sys.owner_empno).toBe('20801')
  })

  test('重复认领同名消费者 → BusinessRuleError（消息含「已接入」）', () => {
    const c = mk()
    c.svc.importExternalConsumer(EXT, 'admin')
    expect(() =>
      c.svc.importExternalConsumer({ ...EXT, system_code: 'EXT2' }, 'admin'),
    ).toThrow(/已接入/)
  })

  test('系统编码冲突 → BusinessRuleError（消息含「编码已存在」）', () => {
    const c = mk()
    c.svc.importExternalConsumer(EXT, 'admin')
    expect(() =>
      c.svc.importExternalConsumer({ ...EXT, consumer_name: 'ext-other' }, 'admin'),
    ).toThrow(/编码已存在/)
  })

  test('外部系统 submit → BusinessRuleError（消息含「外部接入系统」）', () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    expect(() =>
      c.svc.submit(submitInput(id, { items: [{ model_id: c.turbo }] })),
    ).toThrow(/外部接入系统/)
  })

  test('外部系统 adminUpsertGrant → 拒绝', async () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    await expect(
      c.svc.adminUpsertGrant({ systemId: id, model_id: c.turbo, admin: 'admin' }),
    ).rejects.toThrow(/外部接入系统/)
  })

  test('外部系统 adminRevoke → 拒绝', async () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    await expect(
      c.svc.adminRevoke({ systemId: id, model_id: c.turbo, reason: 'x', admin: 'admin' }),
    ).rejects.toThrow(/外部接入系统/)
  })

  test('外部系统 approve → 拒绝（绕过 submit 直插申请单，兜底守卫仍拦截）', async () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    // submit 会拒绝外部系统，故直接经 repo 造一张挂到外部系统的 pending 申请单，验证 approve 的兜底守卫。
    const appId = c.applications.insert(
      {
        system_id: id,
        request_type: 'add',
        applicant_name: '王',
        applicant_empno: 'E1',
        scenario: '直插',
        remark: '',
        initiated_by: 'applicant',
        system_snapshot: { system_code: 'EXT1', name: '外部系统', owner_empnos: ['E1'] },
      },
      NOW,
    )
    c.items.bulkInsert([{ application_id: appId, model_id: c.turbo, requested_expires_at: null }])
    await expect(c.svc.approve(appId, 'admin')).rejects.toThrow(/外部接入系统/)
    // 兜底拦截后：申请仍 pending、无权限产生、消费者保持 external/active/无凭证、不触发同步。
    expect(c.applications.getById(appId)!.status).toBe('pending')
    const consumer = c.consumers.getBySystemId(id)!
    expect(c.grants.getByConsumerAndModel(consumer.id, c.turbo)).toBeUndefined()
    expect(consumer.credential).toBeNull()
    expect(c.syncCalls).toHaveLength(0)
  })

  test('停用外部系统: 系统 disabled + 审计, 但消费者不 markRevoked、不触发同步', async () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    await c.svc.disableSystem(id, 'admin', '不再使用')
    expect(c.systems.getById(id)!.status).toBe('disabled')
    const consumer = c.consumers.getBySystemId(id)!
    expect(consumer.status).toBe('active') // 未 markRevoked
    expect(consumer.sync_state).toBe('synced')
    expect(c.syncCalls).toHaveLength(0)
  })

  test('恢复外部系统: 置回 active, 消费者状态不变、不触发同步', async () => {
    const c = mk()
    const { id } = c.svc.importExternalConsumer(EXT, 'admin')
    await c.svc.disableSystem(id, 'admin', '不再使用')
    await c.svc.restoreSystem(id, 'admin')
    expect(c.systems.getById(id)!.status).toBe('active')
    expect(c.consumers.getBySystemId(id)!.status).toBe('active')
    expect(c.syncCalls).toHaveLength(0)
  })

  test('平台系统对照: 停用仍 markRevoked + 触发同步', async () => {
    const c = mk()
    const sid = seedSystem(c)
    const r1 = c.svc.submit(submitInput(sid, { items: [{ model_id: c.turbo }] }))
    await c.svc.approve(r1.id, 'admin')
    c.syncCalls.length = 0
    await c.svc.disableSystem(r1.systemId, 'admin', '合规整改')
    expect(c.consumers.getBySystemId(r1.systemId)!.status).toBe('revoked')
    expect(c.syncCalls.length).toBeGreaterThan(0)
  })
})
