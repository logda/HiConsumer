import { describe, test, expect } from 'vitest'
import { openDb, type DB } from '../src/lib/db'
import { SystemsRepo } from '../src/lib/db/systems.repo'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'
import { ApplicationsRepo } from '../src/lib/db/applications.repo'
import { ApplicationItemsRepo, type NewApplicationItem } from '../src/lib/db/applicationItems.repo'

/** 建好 FK 父行（系统→申请、模型目录），返回 items repo 与两个已就绪的 model id。 */
function setup(): { items: ApplicationItemsRepo; appId: number; m1: number; m2: number; db: DB } {
  const db = openDb(':memory:')
  const systems = new SystemsRepo(db)
  const models = new ModelCatalogRepo(db)
  const apps = new ApplicationsRepo(db)
  const sysId = systems.insert(
    { system_code: 'S1', name: '系统一', owner_name: '张三', owner_empno: 'E1' },
    't',
  )
  models.upsert({ model_key: 'qwen-turbo', display_name: 'Turbo', route_name: 'r-turbo', enabled: 1, sort_order: 1 }, 't')
  models.upsert({ model_key: 'qwen-max', display_name: 'Max', route_name: 'r-max', enabled: 1, sort_order: 2 }, 't')
  const m1 = models.getByKey('qwen-turbo')!.id
  const m2 = models.getByKey('qwen-max')!.id
  const appId = apps.insert(
    {
      system_id: sysId,
      request_type: 'add',
      applicant_name: '张三',
      applicant_empno: 'E1',
      scenario: '客服',
      remark: '',
      system_snapshot: { system_code: 'S1', name: '系统一', owner_name: '张三', owner_empno: 'E1' },
    },
    't',
  )
  return { items: new ApplicationItemsRepo(db), appId, m1, m2, db }
}

describe('ApplicationItemsRepo', () => {
  test('bulkInsert 返回自增 id, listByApplication 按 id 升序还原', () => {
    const { items, appId, m1, m2 } = setup()
    const rows: NewApplicationItem[] = [
      { application_id: appId, model_id: m1, requested_expires_at: '2026-12-01T00:00:00.000Z' },
      { application_id: appId, model_id: m2, requested_expires_at: null },
    ]
    const ids = items.bulkInsert(rows)
    expect(ids).toEqual([1, 2])
    const list = items.listByApplication(appId)
    expect(list.map((r) => r.model_id)).toEqual([m1, m2])
    expect(list[0].requested_expires_at).toBe('2026-12-01T00:00:00.000Z')
    expect(list[1].requested_expires_at).toBeNull()
    expect(list[0].before_snapshot).toBeNull()
  })

  test('UNIQUE(application_id, model_id): 同单重复模型整批回滚', () => {
    const { items, appId, m1, m2 } = setup()
    expect(() =>
      items.bulkInsert([
        { application_id: appId, model_id: m2, requested_expires_at: null },
        { application_id: appId, model_id: m1, requested_expires_at: null },
        { application_id: appId, model_id: m2, requested_expires_at: null }, // 与本批第二条重复
      ]),
    ).toThrow()
    // 事务回滚：m2 未残留
    expect(items.listByApplication(appId)).toEqual([])
  })

  test('getById 命中/未命中', () => {
    const { items, appId, m1 } = setup()
    const [id] = items.bulkInsert([{ application_id: appId, model_id: m1, requested_expires_at: null }])
    expect(items.getById(id)!.model_id).toBe(m1)
    expect(items.getById(999999)).toBeUndefined()
  })

  test('recordDecision 回写前后快照与权限版本, JSON 往返', () => {
    const { items, appId, m1 } = setup()
    const [id] = items.bulkInsert([{ application_id: appId, model_id: m1, requested_expires_at: null }])
    items.recordDecision(id, {
      before: null,
      after: { status: 'active', expires_at: null, version: 1 },
      grant_version: 1,
    })
    const row = items.getById(id)!
    expect(row.before_snapshot).toBeNull()
    expect(row.after_snapshot).toEqual({ status: 'active', expires_at: null, version: 1 })
    expect(row.grant_version).toBe(1)
  })
})
