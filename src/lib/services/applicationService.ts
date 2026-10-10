import type { ApplicationsRepo, ApplicationRow, NewApplication } from '../db/applications.repo'
import type { ConsumersRepo } from '../db/consumers.repo'
import type { AuditRepo } from '../db/audit.repo'
import { generateApplyCode } from '../code'

/** 状态机非法跃迁（如对非 pending 的申请审批/驳回/撤回）。 */
export class InvalidStateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidStateError'
  }
}

/** ApplicationService 仅需 ConsumerService 的签发能力，用端口隔离便于测试注入 stub。 */
export interface ConsumerServicePort {
  issue(app: ApplicationRow): Promise<{ credential: string; consumerName: string }>
}

export interface ApplicationServiceDeps {
  applications: ApplicationsRepo
  consumers: ConsumersRepo
  consumerService: ConsumerServicePort
  audit: AuditRepo
  clock: () => string
  codeGen: () => string
  tz: string
}

export interface SubmitResult {
  id: number
  applyCode: string
}

export interface ApproveResult {
  credential: string
  consumerName: string
}

/** getStatus 对外返回体：绝不含明文 credential，只暴露掩码与到期时刻。 */
export interface ApplicationStatusView {
  status: string
  business_system: string
  validity_type: string
  expires_at: string | null
  credential_mask: string | null
  /**
   * 已发放 consumer 的生命周期态（Carry-forward#1）：申请人门户据此展示「已过期/已吊销」，
   * 而非只看申请级 status。未发放（pending/rejected/cancelled）时为 null。
   */
  consumer_status: 'active' | 'expired' | 'revoked' | null
}

export class ApplicationService {
  constructor(private deps: ApplicationServiceDeps) {}

  /** 提交申请：生成短码 → 落 pending → 审计 submit。 */
  submit(input: NewApplication): SubmitResult {
    const { applications, audit, clock, codeGen } = this.deps
    const applyCode = codeGen()
    const id = applications.insert(input, applyCode, clock())
    audit.log({
      actor: 'applicant',
      action: 'submit',
      target_type: 'application',
      target_id: id,
      detail: { applyCode, businessSystem: input.business_system },
      created_at: clock(),
    })
    return { id, applyCode }
  }

  /**
   * 审批通过：校验 pending → consumerService.issue（先建网关+落 consumer 行）
   * → 成功后才 setDecision('approved') + 审计。issue 抛错则申请保持 pending，错误上抛。
   * 明文 credential 仅此处随返回体交给管理员一次性转交。
   */
  async approve(id: number, admin: string): Promise<ApproveResult> {
    const { applications, consumerService, audit, clock } = this.deps
    const app = this.requirePending(applications.getById(id), `application ${id}`)
    const result = await consumerService.issue(app) // 抛错 → 不 setDecision，保持 pending
    applications.setDecision(id, 'approved', { decidedBy: admin, decidedAt: clock() })
    audit.log({
      actor: admin,
      action: 'approve',
      target_type: 'application',
      target_id: id,
      detail: { consumerName: result.consumerName },
      created_at: clock(),
    })
    return result
  }

  /** 驳回：校验 pending → setDecision('rejected', reason) + 审计。 */
  reject(id: number, admin: string, reason: string): void {
    const { applications, audit, clock } = this.deps
    this.requirePending(applications.getById(id), `application ${id}`)
    applications.setDecision(id, 'rejected', { decidedBy: admin, decidedAt: clock(), rejectReason: reason })
    audit.log({
      actor: admin,
      action: 'reject',
      target_type: 'application',
      target_id: id,
      detail: { reason },
      created_at: clock(),
    })
  }

  /** 撤回（申请人凭 code）：校验 pending → setDecision('cancelled') + 审计。 */
  cancel(applyCode: string): void {
    const { applications, audit, clock } = this.deps
    const app = this.requirePending(applications.getByCode(applyCode), `applyCode ${applyCode}`)
    applications.setDecision(app.id, 'cancelled', { decidedAt: clock() })
    audit.log({
      actor: 'applicant',
      action: 'cancel',
      target_type: 'application',
      target_id: app.id,
      detail: { applyCode },
      created_at: clock(),
    })
  }

  /** 查状态（申请人免登，凭 code）：无则 null；绝不含明文 credential，仅掩码+到期。 */
  getStatus(applyCode: string): ApplicationStatusView | null {
    const { applications, consumers } = this.deps
    const app = applications.getByCode(applyCode)
    if (!app) return null
    const consumer = consumers.getByApplicationId(app.id)
    return {
      status: app.status,
      business_system: app.business_system,
      validity_type: app.validity_type,
      expires_at: consumer?.expires_at ?? null,
      credential_mask: consumer?.credential_mask ?? null,
      consumer_status: consumer?.status ?? null,
    }
  }

  private requirePending(app: ApplicationRow | undefined, label: string): ApplicationRow {
    if (!app) throw new InvalidStateError(`${label} not found`)
    if (app.status !== 'pending') throw new InvalidStateError(`${label} is not pending (status=${app.status})`)
    return app
  }
}

export { generateApplyCode }
