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

  /**
   * 看板分页：可选 status 过滤 + 可选「我的」范围（empno + 其负责的 systemIds），
   * 按 created_at 倒序切片。
   * 范围口径：applicant_empno = empno OR system_id IN (systemIds)；
   * systemIds 为空数组的唯一效果是「仅看自己提交的」——绝不拼空 IN ()。
   * WHERE 动态拼接仅用占位符，参数逐个参数化绑定，不拼字符串值。
   */
  listPage(opts: {
    status?: ApplicationStatus
    limit: number
    offset: number
    empno?: string
    systemIds?: number[]
  }): ApplicationRow[] {
    const { where, params } = this.scopeConditions(opts.status, opts.empno, opts.systemIds)
    const rows = this.db
      .prepare(`SELECT * FROM applications${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, opts.limit, opts.offset) as RawRow[]
    return rows.map(hydrate)
  }

  /** 总数：与 listPage 同口径（status 可选 + 可选「我的」范围）。 */
  countAll(status?: ApplicationStatus, scope?: { empno: string; systemIds: number[] }): number {
    const { where, params } = this.scopeConditions(status, scope?.empno, scope?.systemIds)
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM applications${where}`).get(...params) as {
      n: number
    }
    return Number(row.n)
  }

  /** 组装 WHERE 子句与参数（占位符参数化，空 IN 由退化为单条件规避）。 */
  private scopeConditions(
    status?: ApplicationStatus,
    empno?: string,
    systemIds?: number[],
  ): { where: string; params: (string | number)[] } {
    const conds: string[] = []
    const params: (string | number)[] = []
    if (status !== undefined) {
      conds.push('status=?')
      params.push(status)
    }
    if (empno !== undefined) {
      if (systemIds !== undefined && systemIds.length > 0) {
        conds.push(`(applicant_empno=? OR system_id IN (${systemIds.map(() => '?').join(',')}))`)
        params.push(empno, ...systemIds)
      } else {
        // 不负责任何系统（或未传 systemIds）：仅看自己提交的。
        conds.push('applicant_empno=?')
        params.push(empno)
      }
    }
    return { where: conds.length > 0 ? ` WHERE ${conds.join(' AND ')}` : '', params }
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
