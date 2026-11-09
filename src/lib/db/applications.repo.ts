import type { DB } from './index'

export type ApplicationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
/** 申请类型：新增 / 续期 / 撤销。一单一种操作，整体通过或驳回。 */
export type RequestType = 'add' | 'renew' | 'revoke'
export type InitiatedBy = 'applicant' | 'admin'

/**
 * 提交时的系统资料快照（管理员核实归属、历史追溯用）。
 * 全链路只用工号（姓名退场）：负责人为工号数组。
 * 历史快照（v5 及以前）存的是 owner_name/owner_empno 两字段，hydrate 时归一为
 * owner_empnos 数组（缺失/空工号归一为空数组），历史行不重写、读取时容错。
 */
export interface SystemSnapshot {
  system_code: string
  name: string
  owner_empnos: string[]
}

export interface ApplicationRow {
  id: number
  system_id: number
  request_type: RequestType
  applicant_name: string
  applicant_empno: string
  scenario: string
  remark: string
  initiated_by: InitiatedBy
  system_snapshot: SystemSnapshot
  status: ApplicationStatus
  created_at: string
  decided_at: string | null
  decided_by: string | null
  reject_reason: string | null
  revoke_reason: string | null
}

export interface NewApplication {
  system_id: number
  request_type: RequestType
  applicant_name: string
  applicant_empno: string
  scenario: string
  remark: string
  initiated_by?: InitiatedBy
  system_snapshot: SystemSnapshot
  revoke_reason?: string | null
}

interface RawRow extends Omit<ApplicationRow, 'system_snapshot'> {
  system_snapshot: string
}

function hydrate(r: RawRow): ApplicationRow {
  const s = JSON.parse(r.system_snapshot) as {
    system_code?: string
    name?: string
    owner_empnos?: unknown
    owner_name?: unknown
    owner_empno?: unknown
  }
  // 历史快照容错归一：无 owner_empnos 数组时从旧单工号字段推导；空工号归一为空数组。
  const legacy = s.owner_empno
  const owner_empnos = Array.isArray(s.owner_empnos)
    ? (s.owner_empnos as string[])
    : typeof legacy === 'string' && legacy.trim() !== ''
      ? [legacy]
      : []
  return {
    ...r,
    system_snapshot: { system_code: s.system_code ?? '', name: s.name ?? '', owner_empnos },
  }
}

export class ApplicationsRepo {
  constructor(private db: DB) {}

  insert(a: NewApplication, createdAt: string): number {
    const info = this.db
      .prepare(
        `INSERT INTO applications
         (system_id, request_type, applicant_name, applicant_empno, scenario, remark,
          initiated_by, system_snapshot, status, created_at, revoke_reason)
         VALUES (@system_id,@request_type,@applicant_name,@applicant_empno,@scenario,@remark,
                 @initiated_by,@system_snapshot,'pending',@created_at,@revoke_reason)`,
      )
      .run({
        system_id: a.system_id,
        request_type: a.request_type,
        applicant_name: a.applicant_name,
        applicant_empno: a.applicant_empno,
        scenario: a.scenario,
        remark: a.remark,
        initiated_by: a.initiated_by ?? 'applicant',
        system_snapshot: JSON.stringify(a.system_snapshot),
        created_at: createdAt,
        revoke_reason: a.revoke_reason ?? null,
      })
    return Number(info.lastInsertRowid)
  }

  getById(id: number): ApplicationRow | undefined {
    const r = this.db.prepare(`SELECT * FROM applications WHERE id=?`).get(id) as RawRow | undefined
    return r ? hydrate(r) : undefined
  }

  listPending(): ApplicationRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM applications WHERE status='pending' ORDER BY created_at ASC, id ASC`)
      .all() as RawRow[]
    return rows.map(hydrate)
  }

  /** 某系统的全部申请，按时间倒序（系统详情页历史）。 */
  listBySystem(systemId: number): ApplicationRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM applications WHERE system_id=? ORDER BY created_at DESC, id DESC`)
      .all(systemId) as RawRow[]
    return rows.map(hydrate)
  }

  /** 公开看板分页：可选 status 过滤，按 created_at 倒序切片。 */
  listPage(opts: { status?: ApplicationStatus; limit: number; offset: number }): ApplicationRow[] {
    const rows = (opts.status
      ? this.db
          .prepare(`SELECT * FROM applications WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
          .all(opts.status, opts.limit, opts.offset)
      : this.db
          .prepare(`SELECT * FROM applications ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
          .all(opts.limit, opts.offset)) as RawRow[]
    return rows.map(hydrate)
  }

  countAll(status?: ApplicationStatus): number {
    const row = (status
      ? this.db.prepare(`SELECT COUNT(*) AS n FROM applications WHERE status=?`).get(status)
      : this.db.prepare(`SELECT COUNT(*) AS n FROM applications`).get()) as { n: number }
    return Number(row.n)
  }

  setDecision(
    id: number,
    status: 'approved' | 'rejected' | 'cancelled',
    opts: { decidedBy?: string | null; decidedAt?: string | null; rejectReason?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE applications SET status=@status, decided_by=@decidedBy, decided_at=@decidedAt, reject_reason=@rejectReason WHERE id=@id`,
      )
      .run({
        id,
        status,
        decidedBy: opts.decidedBy ?? null,
        decidedAt: opts.decidedAt ?? null,
        rejectReason: opts.rejectReason ?? null,
      })
  }
}
