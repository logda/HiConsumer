import { describe, test, expect, vi, afterEach } from 'vitest'
import { openDb } from '../src/lib/db'
import { ConsumersRepo } from '../src/lib/db/consumers.repo'
import { AuditRepo } from '../src/lib/db/audit.repo'
import {
  ConsumerService,
  generateConsumerName,
  generateCredential,
  maskCredential,
} from '../src/lib/services/consumerService'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const app: any = { id: 7, business_system: '订单助手', validity_type: 'short', valid_to: '2026-10-20' }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mk(consoleStub: any) {
  const db = openDb(':memory:')
  return {
    svc: new ConsumerService({
      consumers: new ConsumersRepo(db),
      audit: new AuditRepo(db),
      // 默认 getConsumer 返回 undefined（网关无同名）；用例可覆盖以模拟孤儿。
      console: { getConsumer: async () => undefined, ...consoleStub },
      clock: () => '2026-10-10T00:00:00.000Z',
      tz: 'Asia/Shanghai',
    }),
    db,
  }
}

describe('ConsumerService', () => {
  afterEach(() => vi.restoreAllMocks())

  test('命名: 确定性 + 纯中文回退 agent-<id> + ASCII slug + credential 格式 + 掩码', () => {
    // 断言到具体字面量（去同义反复，M12a）：纯中文无 ASCII → slug 空 → 回退 agent-<id>
    expect(generateConsumerName(7, '订单助手')).toBe('agent-7')
    // ASCII 业务系统名 → slug 小写、空格转 '-'
    expect(generateConsumerName(7, 'Order System')).toBe('agent-order-system-7')
    expect(generateConsumerName(7, 'Order System')).toBe(generateConsumerName(7, 'Order System'))
    expect(generateCredential()).toMatch(/^sk-[A-Za-z0-9]{32}$/)
    expect(maskCredential('sk-abcdefghijklmnopqrstuvwx1234')).toBe('sk-****1234')
  })

  test('issue 成功: 建 consumer + 落库 active + 返回明文一次', async () => {
    const calls: string[] = []
    const { svc, db } = mk({
      createConsumer: async () => {
        calls.push('create')
      },
      deleteConsumer: async () => {
        calls.push('delete')
      },
    })
    const r = await svc.issue(app)
    expect(r.credential).toMatch(/^sk-/)
    expect(calls).toEqual(['create'])
    expect(new ConsumersRepo(db).getByApplicationId(7)!.status).toBe('active')
  })

  test('issue create 失败: 不落 consumer 行, 抛错', async () => {
    const { svc, db } = mk({
      createConsumer: async () => {
        throw new Error('boom')
      },
      deleteConsumer: async () => {},
    })
    await expect(svc.issue(app)).rejects.toThrow('boom')
    expect(new ConsumersRepo(db).getByApplicationId(7)).toBeUndefined()
    expect(new AuditRepo(db).listFor('application', 7).some((a) => a.action === 'sync_failed')).toBe(true)
  })

  test('issue 409 自愈第二次 create 仍失败: 不落行 + sync_failed + 抛错', async () => {
    const { ConsumerConflictError } = await import('../src/lib/higress/consoleClient')
    let n = 0
    const calls: string[] = []
    const { svc, db } = mk({
      createConsumer: async () => {
        calls.push('create')
        if (n++ === 0) throw new ConsumerConflictError('x')
        throw new Error('still failing')
      },
      deleteConsumer: async () => {
        calls.push('delete')
      },
    })
    await expect(svc.issue(app)).rejects.toThrow('still failing')
    expect(calls).toEqual(['create', 'delete', 'create'])
    expect(new ConsumersRepo(db).getByApplicationId(7)).toBeUndefined()
    expect(new AuditRepo(db).listFor('application', 7).some((a) => a.action === 'sync_failed')).toBe(true)
  })

  test('issue 遇 409: 先 delete 再 create', async () => {
    const { ConsumerConflictError } = await import('../src/lib/higress/consoleClient')
    let n = 0
    const calls: string[] = []
    const { svc } = mk({
      createConsumer: async () => {
        calls.push('create')
        if (n++ === 0) throw new ConsumerConflictError('x')
      },
      deleteConsumer: async () => {
        calls.push('delete')
      },
    })
    await svc.issue(app)
    expect(calls).toEqual(['create', 'delete', 'create'])
  })

  test('issue 对同 application 重复发放直接抛错', async () => {
    const { svc, db } = mk({ createConsumer: async () => {}, deleteConsumer: async () => {} })
    await svc.issue(app)
    await expect(svc.issue(app)).rejects.toThrow()
    expect(new ConsumersRepo(db).listAll()).toHaveLength(1)
  })

  test('renew 只改 expires_at 不调 console', async () => {
    let del = 0
    const { svc, db } = mk({
      createConsumer: async () => {},
      deleteConsumer: async () => {
        del++
      },
    })
    await svc.issue(app)
    const id = new ConsumersRepo(db).getByApplicationId(7)!.id
    svc.renew(id, '2026-12-01T00:00:00.000Z', 'admin')
    expect(del).toBe(0)
    expect(new ConsumersRepo(db).getById(id)!.expires_at).toBe('2026-12-01T00:00:00.000Z')
  })

  test('expire 遇 404 也置 expired', async () => {
    const { svc, db } = mk({ createConsumer: async () => {}, deleteConsumer: async () => {} })
    await svc.issue(app)
    const c = new ConsumersRepo(db).getByApplicationId(7)!
    await svc.expire(c, 'system-reaper')
    expect(new ConsumersRepo(db).getById(c.id)!.status).toBe('expired')
  })

  test('revoke 成功置 revoked + 审计', async () => {
    const { svc, db } = mk({ createConsumer: async () => {}, deleteConsumer: async () => {} })
    await svc.issue(app)
    const c = new ConsumersRepo(db).getByApplicationId(7)!
    await svc.revoke(c.id, 'admin')
    expect(new ConsumersRepo(db).getById(c.id)!.status).toBe('revoked')
    expect(new AuditRepo(db).listFor('consumer', c.id).some((a) => a.action === 'revoke')).toBe(true)
  })

  test('expire console 失败: 保持 active + 抛错 + sync_failed', async () => {
    const { svc, db } = mk({
      createConsumer: async () => {},
      deleteConsumer: async () => {
        throw new Error('net down')
      },
    })
    await svc.issue(app)
    const c = new ConsumersRepo(db).getByApplicationId(7)!
    await expect(svc.expire(c, 'system-reaper')).rejects.toThrow('net down')
    expect(new ConsumersRepo(db).getById(c.id)!.status).toBe('active')
    expect(new AuditRepo(db).listFor('consumer', c.id).some((a) => a.action === 'sync_failed')).toBe(true)
  })

  test('C1: 网关已存在同名(孤儿) → 审计 name_conflict 后仍幂等替换签发成功', async () => {
    const calls: string[] = []
    const { svc, db } = mk({
      getConsumer: async () => ({ name: 'agent-7' }), // 上次中断遗留的孤儿
      createConsumer: async () => {
        calls.push('create')
      },
      deleteConsumer: async () => {
        calls.push('delete')
      },
    })
    const r = await svc.issue(app)
    expect(r.credential).toMatch(/^sk-/)
    expect(calls).toEqual(['create']) // 预检只审计不删, 由 create 幂等 upsert 替换
    expect(new AuditRepo(db).listFor('application', 7).some((a) => a.action === 'name_conflict')).toBe(true)
    expect(new ConsumersRepo(db).getByApplicationId(7)!.status).toBe('active')
  })

  test('I6: 落库失败 → 回滚网关 consumer + 审计 orphan_rolled_back + 抛错', async () => {
    const calls: string[] = []
    const { svc, db } = mk({
      createConsumer: async () => {
        calls.push('create')
      },
      deleteConsumer: async () => {
        calls.push('delete')
      },
    })
    vi.spyOn(ConsumersRepo.prototype, 'insert').mockImplementationOnce(() => {
      throw new Error('db full')
    })
    await expect(svc.issue(app)).rejects.toThrow('db full')
    expect(calls).toEqual(['create', 'delete']) // 落库失败触发网关回滚删除
    expect(new AuditRepo(db).listFor('application', 7).some((a) => a.action === 'orphan_rolled_back')).toBe(true)
    expect(new ConsumersRepo(db).getByApplicationId(7)).toBeUndefined()
  })
})
