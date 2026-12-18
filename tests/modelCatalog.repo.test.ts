import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'

describe('ModelCatalogRepo', () => {
  test('upsert 幂等(不新增) + listEnabled 过滤 + setEnabled', () => {
    const r = new ModelCatalogRepo(openDb(':memory:'))
    r.upsert({ model_key: 'qwen-turbo', display_name: '通义千问-Turbo', enabled: 1, sort_order: 1 }, 't')
    r.upsert({ model_key: 'qwen-turbo', display_name: '改名', enabled: 1, sort_order: 1 }, 't2')
    r.upsert({ model_key: 'gpt-4o', display_name: 'GPT-4o', enabled: 0, sort_order: 2 }, 't')
    expect(r.listAll()).toHaveLength(2)
    expect(r.listEnabled().map((m) => m.model_key)).toEqual(['qwen-turbo'])
    expect(r.listAll().find((m) => m.model_key === 'qwen-turbo')!.display_name).toBe('改名')
  })

  test('setEnabled 切换启用状态', () => {
    const r = new ModelCatalogRepo(openDb(':memory:'))
    r.upsert({ model_key: 'm1', display_name: 'M1', enabled: 1, sort_order: 1 }, 't')
    const id = r.listAll()[0].id
    r.setEnabled(id, 0, 't2')
    expect(r.listEnabled()).toHaveLength(0)
  })

  test('路由唯一性仅约束启用模型：禁用条目的路由可被复用；启用条目互斥；getByRouteName 只返回启用条目', () => {
    const r = new ModelCatalogRepo(openDb(':memory:'))
    r.upsert({ model_key: 'bad-key', display_name: '写错', route_name: 'r-shared', enabled: 0, sort_order: 1 }, 't')
    r.upsert({ model_key: 'good-key', display_name: '正确', route_name: 'r-shared', enabled: 1, sort_order: 2 }, 't')
    expect(r.getByRouteName('r-shared')?.model_key).toBe('good-key')
    // 启用条目之间撞路由由 DB 部分唯一索引兜底拒绝
    expect(() =>
      r.upsert({ model_key: 'another', display_name: 'x', route_name: 'r-shared', enabled: 1, sort_order: 3 }, 't'),
    ).toThrow(/UNIQUE/)
    // 同一 model_key 更新自身（含改路由为占用路由）不冲突
    r.upsert({ model_key: 'good-key', display_name: '改名', route_name: 'r-shared', enabled: 1, sort_order: 2 }, 't2')
    expect(r.getByKey('good-key')?.display_name).toBe('改名')
    expect(r.getByRouteName('none')).toBeUndefined()
  })
})
