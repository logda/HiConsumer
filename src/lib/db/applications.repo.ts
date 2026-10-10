import type { DB } from './index'

export type ApplicationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export type ValidityType = 'long' | 'short'

export interface ApplicationRow {
  id: number
  apply_code: string
  applicant_name: string
  applicant_empno: string
  business_system: string
  scenario: string
  models: string[]
  remark: string
  validity_type: ValidityType
  valid_from: string | null
  valid_to: string | null
  status: ApplicationStatus
  created_at: string
  decided_at: string | null
  decided_by: string | null
  reject_reason: string | null
}

export interface NewApplication {
  applicant_name: string
  applicant_empno: string
  business_system: string
  scenario: string
  models: string[]
  remark: string
  validity_type: ValidityType
  valid_from: string | null
  valid_to: string | null
}

interface RawRow extends Omit<ApplicationRow, 'models'> {
  models: string
}

function hydrate(r: RawRow): ApplicationRow {
  return { ...r, models: JSON.parse(r.models) as string[] }
}

export class ApplicationsRepo {
  constructor(private db: DB) {}

  insert(a: NewApplication, applyCode: string, createdAt: string): number {
    const info = this.db
      .prepare(
        `INSERT INTO applications
         (apply_code, applicant_name, applicant_empno, business_system, scenario, models, remark,
          validity_type, valid_from, valid_to, status, created_at)
         VALUES (@apply_code,@applicant_name,@applicant_empno,@business_system,@scenario,@models,@remark,
                 @validity_type,@valid_from,@valid_to,'pending',@created_at)`,
      )
      .run({
        apply_code: applyCode,
        applicant_name: a.applicant_name,
        applicant_empno: a.applicant_empno,
        business_system: a.business_system,
        scenario: a.scenario,
        models: JSON.stringify(a.models),
        remark: a.remark,
        validity_type: a.validity_type,
        valid_from: a.valid_from,
        valid_to: a.valid_to,
        created_at: createdAt,
      })
    return Number(info.lastInsertRowid)
  }

  getById(id: number): ApplicationRow | undefined {
    const r = this.db.prepare(`SELECT * FROM applications WHERE id=?`).get(id) as RawRow | undefined
    return r ? hydrate(r) : undefined
  }

  getByCode(code: string): ApplicationRow | undefined {
    const r = this.db.prepare(`SELECT * FROM applications WHERE apply_code=?`).get(code) as RawRow | undefined
    return r ? hydrate(r) : undefined
  }

  listPending(): ApplicationRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM applications WHERE status='pending' ORDER BY created_at ASC, id ASC`)
      .all() as RawRow[]
    return rows.map(hydrate)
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
