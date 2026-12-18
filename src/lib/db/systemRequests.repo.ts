import type { DB } from './index'

/**
 * 新建系统申请状态：pending 待审批 / approved 已通过（已建档，system_id 回填）/ rejected 已驳回。
 */
export type SystemRequestStatus = 'pending' | 'approved' | 'rejected'

export interface SystemRequestRow {
  id: number
  system_code: string
  name: string
  /** 去重后的负责人工号数组（库内以 JSON 存储，hydrate 还原）。 */
  owner_empnos: string[]
  applicant_empno: string
  reason: string
  status: SystemRequestStatus
  created_at: string
  decided_at: string | null
  decided_by: string | null
  reject_reason: string | null
  /** 审批通过后建档得到的 business_systems.id；待审批/已驳回为 null。 */
  system_id: number | null
}

export interface NewSystemRequest {
  system_code: string
  name: string
  owner_empnos: string[]
  applicant_empno: string
  reason: string
}

interface RawRow extends Omit<SystemRequestRow, 'owner_empnos'> {
  owner_empnos: string
}

function hydrate(r: RawRow): SystemRequestRow {
  let owner_empnos: string[] = []
  try {
    const parsed = JSON.parse(r.owner_empnos) as unknown
    if (Array.isArray(parsed)) owner_empnos = parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    /* 损坏的 JSON 归一为空数组，不影响列表读取 */
  }
  return { ...r, owner_empnos }
}

export class SystemRequestsRepo {
  constructor(private db: DB) {}

  insert(r: NewSystemRequest, nowIso: string): number {
    const info = this.db
      .prepare(
        `INSERT INTO system_requests
           (system_code, name, owner_empnos, applicant_empno, reason, status, created_at)
         VALUES (@system_code,@name,@owner_empnos,@applicant_empno,@reason,'pending',@created_at)`,
      )
      .run({
        system_code: r.system_code,
        name: r.name,
        owner_empnos: JSON.stringify(r.owner_empnos),
        applicant_empno: r.applicant_empno,
        reason: r.reason,
        created_at: nowIso,
      })
    return Number(info.lastInsertRowid)
  }

  getById(id: number): SystemRequestRow | undefined {
    const r = this.db.prepare(`SELECT * FROM system_requests WHERE id=?`).get(id) as RawRow | undefined
    return r ? hydrate(r) : undefined
  }

  /** 待审批列表（审批队列），按提交时间升序（先到先审）。 */
  listPending(): SystemRequestRow[] {
    return (this.db.prepare(`SELECT * FROM system_requests WHERE status='pending' ORDER BY id ASC`).all() as RawRow[]).map(
      hydrate,
    )
  }

  /** 管理端列表：可选状态过滤，按 id 倒序。 */
  list(status?: SystemRequestStatus): SystemRequestRow[] {
    const rows = (
      status
        ? this.db.prepare(`SELECT * FROM system_requests WHERE status=? ORDER BY id DESC`).all(status)
        : this.db.prepare(`SELECT * FROM system_requests ORDER BY id DESC`).all()
    ) as RawRow[]
    return rows.map(hydrate)
  }

  /** 某人提交的全部申请，按 id 倒序（「我的系统申请」）。 */
  listByApplicant(empno: string): SystemRequestRow[] {
    return (
      this.db.prepare(`SELECT * FROM system_requests WHERE applicant_empno=? ORDER BY id DESC`).all(empno) as RawRow[]
    ).map(hydrate)
  }

  /** 是否存在该编码的待审批申请（编码在提交时已归一化）。 */
  hasPendingForCode(systemCode: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM system_requests WHERE system_code=? AND status='pending' LIMIT 1`)
        .get(systemCode) != null
    )
  }

  /** 审批落库：通过时回填 system_id；驳回时写 reject_reason。 */
  setDecision(
    id: number,
    decision:
      | { status: 'approved'; decidedBy: string; decidedAt: string; systemId: number }
      | { status: 'rejected'; decidedBy: string; decidedAt: string; rejectReason: string },
  ): void {
    this.db
      .prepare(
        `UPDATE system_requests
         SET status=@status, decided_by=@decidedBy, decided_at=@decidedAt,
             reject_reason=@rejectReason, system_id=@systemId
         WHERE id=@id`,
      )
      .run({
        id,
        status: decision.status,
        decidedBy: decision.decidedBy,
        decidedAt: decision.decidedAt,
        rejectReason: decision.status === 'rejected' ? decision.rejectReason : null,
        systemId: decision.status === 'approved' ? decision.systemId : null,
      })
  }
}
