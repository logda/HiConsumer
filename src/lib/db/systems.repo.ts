import type { DB } from './index'

/** 系统状态：pending 待确认（首次申请建档）/ active 启用 / disabled 停用。 */
export type SystemStatus = 'pending' | 'active' | 'disabled'

/** 系统来源：platform 平台创建（可纳管）/ external 外部接入（只读，仅用量归属展示）。 */
export type SystemOrigin = 'platform' | 'external'

export interface SystemRow {
  id: number
  system_code: string
  name: string
  owner_name: string
  owner_empno: string
  status: SystemStatus
  origin: SystemOrigin
  disabled_reason: string | null
  created_at: string
  updated_at: string
}

export interface NewSystem {
  system_code: string
  name: string
  owner_name: string
  owner_empno: string
  status?: SystemStatus
  origin?: SystemOrigin
}

/**
 * 业务系统主数据仓储。system_code 的归一化（去空格 + 大写）由服务层完成后写入，
 * 唯一性由 DB 的 UNIQUE 约束强制；名称可改，编码及 id 不随名称变化。
 */
export class SystemsRepo {
  constructor(private db: DB) {}

  insert(s: NewSystem, nowIso: string): number {
    const info = this.db
      .prepare(
        `INSERT INTO business_systems
         (system_code, name, owner_name, owner_empno, status, origin, created_at, updated_at)
         VALUES (@system_code,@name,@owner_name,@owner_empno,@status,@origin,@now,@now)`,
      )
      .run({
        system_code: s.system_code,
        name: s.name,
        owner_name: s.owner_name,
        owner_empno: s.owner_empno,
        status: s.status ?? 'pending',
        origin: s.origin ?? 'platform',
        now: nowIso,
      })
    return Number(info.lastInsertRowid)
  }

  getById(id: number): SystemRow | undefined {
    return this.db.prepare(`SELECT * FROM business_systems WHERE id=?`).get(id) as
      | SystemRow
      | undefined
  }

  getByCode(systemCode: string): SystemRow | undefined {
    return this.db.prepare(`SELECT * FROM business_systems WHERE system_code=?`).get(systemCode) as
      | SystemRow
      | undefined
  }

  /** 管理端系统列表：可选状态过滤，按 id 升序。 */
  list(status?: SystemStatus): SystemRow[] {
    return (status
      ? this.db.prepare(`SELECT * FROM business_systems WHERE status=? ORDER BY id ASC`).all(status)
      : this.db.prepare(`SELECT * FROM business_systems ORDER BY id ASC`).all()) as SystemRow[]
  }

  /** 更新名称/负责人（编码不可改），刷新 updated_at。 */
  updateProfile(
    id: number,
    patch: { name?: string; owner_name?: string; owner_empno?: string },
    nowIso: string,
  ): void {
    const sets = ['updated_at=?']
    const params: (string | number)[] = [nowIso]
    if (patch.name !== undefined) {
      sets.push('name=?')
      params.push(patch.name)
    }
    if (patch.owner_name !== undefined) {
      sets.push('owner_name=?')
      params.push(patch.owner_name)
    }
    if (patch.owner_empno !== undefined) {
      sets.push('owner_empno=?')
      params.push(patch.owner_empno)
    }
    params.push(id)
    this.db.prepare(`UPDATE business_systems SET ${sets.join(', ')} WHERE id=?`).run(...params)
  }

  setStatus(
    id: number,
    status: SystemStatus,
    nowIso: string,
    disabledReason: string | null = null,
  ): void {
    this.db
      .prepare(`UPDATE business_systems SET status=?, disabled_reason=?, updated_at=? WHERE id=?`)
      .run(status, disabledReason, nowIso, id)
  }
}
