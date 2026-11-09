import type { DB } from './index'

/**
 * 系统负责人多对多仓储（v6）：全链路只用工号（姓名退场）。
 * 工号统一 trim 后入库，(system_id, owner_empno) 唯一性由 DB UNIQUE 约束兜底。
 * 事务边界由调用方（service 层单事务）保证，本仓储自身不开事务。
 */
export class SystemOwnersRepo {
  constructor(private db: DB) {}

  /** 某系统的全部负责人工号，按 id 升序（即录入顺序）。 */
  listBySystem(systemId: number): string[] {
    return (
      this.db
        .prepare(`SELECT owner_empno FROM system_owners WHERE system_id=? ORDER BY id ASC`)
        .all(systemId) as { owner_empno: string }[]
    ).map((r) => r.owner_empno)
  }

  /** 某工号负责的全部 system_id，按 id 升序（「我的系统」/看板过滤数据源）。 */
  listOwnedSystemIds(empno: string): number[] {
    return (
      this.db
        .prepare(`SELECT system_id FROM system_owners WHERE owner_empno=? ORDER BY id ASC`)
        .all(empno.trim()) as { system_id: number }[]
    ).map((r) => r.system_id)
  }

  /** 该工号是否为该系统负责人（trim 后精确匹配）。 */
  isOwner(systemId: number, empno: string): boolean {
    const e = empno.trim()
    if (!e) return false
    return (
      this.db
        .prepare(`SELECT 1 FROM system_owners WHERE system_id=? AND owner_empno=?`)
        .get(systemId, e) != null
    )
  }

  /** 添加负责人：工号 trim 后 INSERT OR IGNORE（重复幂等）。 */
  add(systemId: number, empno: string, nowIso: string): void {
    const e = empno.trim()
    if (!e) return
    this.db
      .prepare(
        `INSERT OR IGNORE INTO system_owners (system_id, owner_empno, created_at) VALUES (?,?,?)`,
      )
      .run(systemId, e, nowIso)
  }

  /** 移除负责人：删除该 (system, empno) 行；不存在则 no-op。 */
  remove(systemId: number, empno: string): void {
    this.db
      .prepare(`DELETE FROM system_owners WHERE system_id=? AND owner_empno=?`)
      .run(systemId, empno.trim())
  }

  /** 整体替换该系统的负责人集合：全删 + 逐个 add（去重/trim 由 add 保证）。 */
  replaceAll(systemId: number, empnos: string[], nowIso: string): void {
    this.db.prepare(`DELETE FROM system_owners WHERE system_id=?`).run(systemId)
    for (const e of empnos) this.add(systemId, e, nowIso)
  }
}
