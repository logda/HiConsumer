import { describe, test, expect } from 'vitest'
import { openDb } from '../src/lib/db'
import { ModelCatalogRepo } from '../src/lib/db/modelCatalog.repo'

describe('ModelCatalogRepo', () => {
  test('upsert 幂等(不新增) + listEnabled 过滤 + setEnabled', () => {
    const r = new ModelCatalogRepo(openDb(':memory:'))
    r.upsert({ model_key: 'qwen-turbo', display_name: '通义千问-Turbo', enabled: 1, sort_order: 1 }, 't')
    r.upsert({ model_key: 'qwen-turbo', display_name: '改名', enabled: 1, sort_order: 1 }, 't2')
    const gpt = r.upsert({ model_key: 'gpt-4o', display_name: 'GPT-4o', enabled: 0, sort_order: 2 }, 't')
    expect(r.listAll()).toHaveLength(2)
    expect(r.listEnabled().map((m) => m.model_key)).toEqual(['qwen-turbo'])
    expect(r.listAll().find((m) => m.model_key === 'qwen-turbo')!.display_name).toBe('改名')
    void gpt
  })

  test('setEnabled 切换启用状态', () => {
    const r = new ModelCatalogRepo(openDb(':memory:'))
    r.upsert({ model_key: 'm1', display_name: 'M1', enabled: 1, sort_order: 1 }, 't')
    const id = r.listAll()[0].id
    r.setEnabled(id, 0, 't2')
    expect(r.listEnabled()).toHaveLength(0)
  })
})
