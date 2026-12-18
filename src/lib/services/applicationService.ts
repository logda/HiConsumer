import type { DB } from '../db'
import type { SystemsRepo, SystemStatus } from '../db/systems.repo'
import type { ConsumersRepo } from '../db/consumers.repo'
import type { ApplicationsRepo, ApplicationRow, RequestType } from '../db/applications.repo'
import type { ApplicationItemsRepo, ApplicationItemRow, GrantSnapshot } from '../db/applicationItems.repo'
import type { GrantRepo, GrantRow } from '../db/grants.repo'
import type { ModelCatalogRepo, ModelRow } from '../db/modelCatalog.repo'
import type { AuditRepo } from '../db/audit.repo'
import type { SystemOwnersRepo } from '../db/systemOwners.repo'
import type { SystemRequestsRepo, SystemRequestRow } from '../db/systemRequests.repo'
import type { ExternalImportInput, SystemRequestInput } from '../validation/applicationSchema'
import { generateConsumerName, generateCredential, maskCredential, normalizeExpiry } from './identity'

/** 状态机非法跃迁（如对非 pending 的申请审批/驳回/撤回）。 */
export class InvalidStateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidStateError'
  }
}

/** 业务规则冲突/校验失败（重复系统编码、模型不可申请、新增遇有效权限、续期缩短等）。整体拒绝，不产生部分变更。 */
export class BusinessRuleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BusinessRuleError'
  }
}

/**
 * 跨模块身份稳健的类型守卫。Next 会把 applicationService 同时打进 (instrument) 与 (rsc)
 * 两个 webpack 层，错误类被复制成两份类身份，API 路由里的 `err instanceof XxxError` 会漏判，
 * 令承诺的 400/409 退化为 500。改用实例上稳定的 `name` 字符串判定（Error 为全局内建，不被复制）。
 */
export function isInvalidStateError(err: unknown): err is InvalidStateError {
  return err instanceof Error && err.name === 'InvalidStateError'
}

export function isBusinessRuleError(err: unknown): err is BusinessRuleError {
  return err instanceof Error && err.name === 'BusinessRuleError'
}

/** 外部接入系统只读：不允许申请/授权/撤销等任何权限写操作（spec §5）。 */
const EXTERNAL_READONLY_MSG = '外部接入系统不支持权限管理'

/** 归一化系统编码：去首尾空格 + 大写；只接受字母/数字/._- 分隔符，否则拒绝。 */
export function normalizeSystemCode(raw: string): string {
  const code = (raw || '').trim().toUpperCase()
  if (!/^[A-Z0-9._-]+$/.test(code)) {
    throw new BusinessRuleError(`系统编码格式非法（仅允许字母、数字与 . _ - 分隔符）：${raw}`)
  }
  return code
}

/** 提交后触发一次统一同步的端口（Task 4 的统一授权同步服务实现；测试注入 stub）。best-effort，失败不阻塞已提交的业务决策。 */
export interface SyncTriggerPort {
  trigger(actor: string): Promise<void>
}

export interface ApplicationServiceDeps {
  db: DB
  systems: SystemsRepo
  /** 多负责人（v6）：权威数据源在 system_owners；business_systems 两列仅留存量兼容。 */
  systemOwners: SystemOwnersRepo
  /** 新建系统申请（v7）：用户提交、管理员审批，通过即建档。 */
  systemRequests: SystemRequestsRepo
  consumers: ConsumersRepo
  applications: ApplicationsRepo
  items: ApplicationItemsRepo
  grants: GrantRepo
  modelCatalog: ModelCatalogRepo
  audit: AuditRepo
  sync: SyncTriggerPort
  clock: () => string
  tz: string
  /** 可注入的凭证生成器（测试用确定性 Key）。缺省用 generateCredential。 */
  genCredential?: () => string
}

export interface SubmitItemInput {
  model_id: number
  /** 申请到期日：null/缺省=长期；'YYYY-MM-DD' 或完整 ISO 归一化为 UTC。 */
  requested_expires_at?: string | null
}

export interface NewSystemInput {
  system_code: string
  name: string
  /** 负责人工号数组（全链路只用工号，姓名退场）。 */
  owner_empnos: string[]
}

/** 管理端新增/更新模型条目入参（POST upsert 与 PATCH 共用）。 */
export interface SaveModelInput {
  model_key: string
  display_name: string
  enabled: number
  sort_order: number
  route_name: string | null
}

export interface SubmitInput {
  /** 归属的已有系统（必填；新系统建档已收归管理端）。 */
  system_id: number
  request_type: RequestType
  /** 申请人由网关身份（requireUser）在路由层注入；service 校验其须为系统负责人。 */
  applicant_empno: string
  scenario: string
  remark?: string
  items: SubmitItemInput[]
}

export interface SubmitResult {
  id: number
  systemId: number
  systemStatus: SystemStatus
}

export interface ApproveResult {
  applicationId: number
  systemId: number
  consumerName: string
  /** 本次是否首次开通网关身份（生成了新 Key）。Key 不随响应返回，走管理员保护接口按需查看。 */
  firstActivated: boolean
  syncPending: true
}

interface Plan {
  item: ApplicationItemRow
  model: ModelRow
  current: GrantRow | undefined
  action: 'upsert' | 'revoke'
  expires_at: string | null
}

export class ApplicationService {
  constructor(private deps: ApplicationServiceDeps) {}

  /**
   * 提交申请（单事务）：解析已有系统 → 预留系统级消费者身份 →
   * 落申请单 + 明细 + 审计。新系统建档已收归管理端（adminCreateSystem），本方法不再建档。
   * 所有校验（模型可用/唯一、系统未停用、到期日合法）在事务前或事务内完成，
   * 任一失败整体回滚，不产生部分数据。
   */
  submit(input: SubmitInput): SubmitResult {
    const { db, systems, systemOwners, consumers, applications, items, modelCatalog, audit, clock, tz } = this.deps
    const now = clock()

    if (!input.items || input.items.length === 0) throw new BusinessRuleError('至少选择一个模型')
    const modelIds = input.items.map((i) => i.model_id)
    if (new Set(modelIds).size !== modelIds.length) {
      throw new BusinessRuleError('同一申请不可重复选择同一模型')
    }
    // 模型可用性校验：撤销不受"是否接受新申请/是否绑定路由"限制，只要求模型存在。
    for (const it of input.items) {
      const m = modelCatalog.getById(it.model_id)
      if (!m) throw new BusinessRuleError(`模型不存在: ${it.model_id}`)
      if (input.request_type !== 'revoke') {
        if (!m.enabled) throw new BusinessRuleError(`模型已停用申请: ${m.model_key}`)
        if (!m.route_name) throw new BusinessRuleError(`模型未绑定有效路由，不能申请: ${m.model_key}`)
      }
    }
    // 到期日归一化（在任何副作用前校验非法值）
    const normalized = input.items.map((it) => ({
      model_id: it.model_id,
      requested_expires_at: normalizeExpiry(it.requested_expires_at ?? null, tz),
    }))

    const run = db.transaction((): SubmitResult => {
      const s = systems.getById(input.system_id)
      if (!s) throw new BusinessRuleError(`系统不存在: ${input.system_id}`)
      if (s.origin === 'external') throw new BusinessRuleError(EXTERNAL_READONLY_MSG)
      const systemId = s.id
      // 只有系统负责人可提交申请（工号由守卫注入，不可伪造他人身份）。
      if (!systemOwners.isOwner(systemId, input.applicant_empno)) {
        throw new BusinessRuleError('只有系统负责人可提交申请')
      }

      const system = systems.getById(systemId)!
      if (input.request_type !== 'revoke' && system.status === 'disabled') {
        throw new BusinessRuleError('系统已停用，不能提交新增或续期申请')
      }

      // 预留系统级消费者身份（不存在时）：仅本地预留，不生成网关凭证。
      if (!consumers.getBySystemId(systemId)) {
        consumers.reserve({
          system_id: systemId,
          consumer_name: generateConsumerName(system.system_code, systemId),
          created_at: now,
        })
      }

      const appId = applications.insert(
        {
          system_id: systemId,
          request_type: input.request_type,
          // 姓名退场：applicant_name 恒写空串，只用工号。
          applicant_name: '',
          applicant_empno: input.applicant_empno,
          scenario: input.scenario,
          remark: input.remark ?? '',
          initiated_by: 'applicant',
          system_snapshot: {
            system_code: system.system_code,
            name: system.name,
            owner_empnos: systemOwners.listBySystem(systemId),
          },
        },
        now,
      )
      items.bulkInsert(
        normalized.map((n) => ({
          application_id: appId,
          model_id: n.model_id,
          requested_expires_at: n.requested_expires_at,
        })),
      )
      audit.log({
        actor: input.applicant_empno,
        action: 'submit',
        target_type: 'application',
        target_id: appId,
        detail: {
          systemId,
          requestType: input.request_type,
          models: normalized.map((n) => n.model_id),
        },
        created_at: now,
      })
      return { id: appId, systemId, systemStatus: system.status }
    })
    return run()
  }

  /**
   * 管理端新增/更新模型条目。路由唯一性只约束启用中的模型（DB 为部分唯一索引）：
   * 启用条目不得与另一启用条目绑定同一路由（否则权限粒度退化为路由级）；
   * 禁用条目保留的路由绑定不占用路由，可被新条目复用（如禁用写错 model_key 的条目后新建正确条目）。
   */
  saveModel(input: SaveModelInput): void {
    const { modelCatalog, clock } = this.deps
    if (input.route_name) {
      const holder = modelCatalog.getByRouteName(input.route_name)
      if (holder && holder.model_key !== input.model_key) {
        throw new BusinessRuleError(
          `路由 ${input.route_name} 已被启用中的模型 ${holder.model_key} 占用，请先禁用或解绑该模型`,
        )
      }
    }
    modelCatalog.upsert(input, clock())
  }

  /**
   * 管理员建档（单事务）：归一化系统编码 → 重复校验 → 插入 active 系统 → 审计。
   * 建档即 active（区别于申请随单建档的 pending）；不预建消费者身份，
   * 消费者在首次授权/申请时懒预留。
   */
  adminCreateSystem(input: NewSystemInput, admin: string): { id: number } {
    const { db, systems, audit, clock } = this.deps
    const now = clock()
    const id = db.transaction((): number => {
      const code = normalizeSystemCode(input.system_code)
      if (systems.getByCode(code)) {
        throw new BusinessRuleError(`系统编码已存在: ${code}`)
      }
      const newId = this.insertSystem({ system_code: code, name: input.name.trim(), owner_empnos: input.owner_empnos }, now)
      audit.log({
        actor: admin,
        action: 'create_system',
        target_type: 'system',
        target_id: newId,
        detail: { system_code: code, name: input.name.trim() },
        created_at: now,
      })
      return newId
    })()
    return { id }
  }

  /**
   * 用户提交新建系统申请：归一化编码 → 编码未被占用且无同编码待审批单 → 落申请单 + 审计。
   * 不建档（建档在审批通过时进行）；提交人工号由路由层按网关身份注入。
   */
  submitSystemRequest(input: SystemRequestInput, applicantEmpno: string): { id: number } {
    const { systemRequests, systems, audit, clock } = this.deps
    const now = clock()
    const code = normalizeSystemCode(input.system_code)
    const ownerEmpnos = [...new Set(input.owner_empnos.map((e) => e.trim()))]
    if (systems.getByCode(code)) {
      throw new BusinessRuleError(`系统编码已存在: ${code}`)
    }
    if (systemRequests.hasPendingForCode(code)) {
      throw new BusinessRuleError(`系统编码 ${code} 已有待审批的申请`)
    }
    const name = input.name.trim()
    const id = systemRequests.insert(
      { system_code: code, name, owner_empnos: ownerEmpnos, applicant_empno: applicantEmpno, reason: input.reason?.trim() ?? '' },
      now,
    )
    audit.log({
      actor: applicantEmpno,
      action: 'submit_system_request',
      target_type: 'system_request',
      target_id: id,
      detail: { system_code: code, name, owner_empnos: ownerEmpnos },
      created_at: now,
    })
    return { id }
  }

  /**
   * 审批通过系统申请（单事务）：申请须待审批 → 提交后编码若已被占用则冲突回滚 → 建档（active、
   * 负责人为申请时填写的工号）→ 回填 system_id + 审计。建档口径与管理端直接建档一致。
   */
  approveSystemRequest(id: number, admin: string): { systemId: number } {
    const { db, systems, systemRequests, audit, clock } = this.deps
    const now = clock()
    return db.transaction((): { systemId: number } => {
      const req = this.requirePendingSystemRequest(systemRequests.getById(id), `system_request ${id}`)
      const code = normalizeSystemCode(req.system_code)
      if (systems.getByCode(code)) {
        throw new BusinessRuleError(`系统编码已存在: ${code}`)
      }
      const systemId = this.insertSystem({ system_code: code, name: req.name, owner_empnos: req.owner_empnos }, now)
      systemRequests.setDecision(id, { status: 'approved', decidedBy: admin, decidedAt: now, systemId })
      audit.log({
        actor: admin,
        action: 'approve_system_request',
        target_type: 'system_request',
        target_id: id,
        detail: { systemId, system_code: code, name: req.name },
        created_at: now,
      })
      return { systemId }
    })()
  }

  /** 驳回系统申请：校验待审批 → 置 rejected（记录原因）+ 审计（单事务）。 */
  rejectSystemRequest(id: number, admin: string, reason: string): void {
    const { db, systemRequests, audit, clock } = this.deps
    const now = clock()
    db.transaction(() => {
      this.requirePendingSystemRequest(systemRequests.getById(id), `system_request ${id}`)
      systemRequests.setDecision(id, { status: 'rejected', decidedBy: admin, decidedAt: now, rejectReason: reason })
      audit.log({
        actor: admin,
        action: 'reject_system_request',
        target_type: 'system_request',
        target_id: id,
        detail: { reason },
        created_at: now,
      })
    })()
  }

  /** 建档写入（调用方保证在事务内，且编码已归一化并校验唯一）：插入 active 系统 + 负责人集合。 */
  private insertSystem(
    input: { system_code: string; name: string; owner_empnos: string[] },
    now: string,
  ): number {
    const { systems, systemOwners } = this.deps
    const newId = systems.insert(
      {
        system_code: input.system_code,
        name: input.name,
        // 姓名退场：owner_name 恒写空串；owner_empno 写首工号（存量列兼容，权威数据在 system_owners）。
        owner_name: '',
        owner_empno: input.owner_empnos[0] ?? '',
        status: 'active',
      },
      now,
    )
    systemOwners.replaceAll(newId, input.owner_empnos, now)
    return newId
  }

  /**
   * 外部消费者认领建档（spec §4.2）：把 Higress 上已存在的消费者接入为只读外部系统。
   * 单事务：校验 consumer_name 未入库 + system_code 归一化唯一 → 插入 external 系统（active）
   * + external 消费者（active、无凭证、synced）+ 审计。事务内不调网关、不触发同步——
   * 外部身份的准入完全由 Higress 侧原有方式管理，平台只做用量归属展示。
   */
  importExternalConsumer(input: ExternalImportInput, admin: string): { id: number } {
    const { db, systems, systemOwners, consumers, audit, clock } = this.deps
    const now = clock()
    const id = db.transaction((): number => {
      const consumerName = input.consumer_name.trim()
      if (consumers.getByConsumerName(consumerName)) {
        throw new BusinessRuleError(`该消费者已接入或已由平台管理: ${consumerName}`)
      }
      const code = normalizeSystemCode(input.system_code)
      if (systems.getByCode(code)) {
        throw new BusinessRuleError(`系统编码已存在: ${code}`)
      }
      const newId = systems.insert(
        {
          system_code: code,
          name: input.name.trim(),
          // 姓名退场：与 adminCreateSystem 同口径。
          owner_name: '',
          owner_empno: input.owner_empnos[0] ?? '',
          status: 'active',
          origin: 'external',
        },
        now,
      )
      systemOwners.replaceAll(newId, input.owner_empnos, now)
      // 外部消费者：status=active（既有身份可用）、无凭证（Key 在外部）、origin=external。
      const cid = consumers.reserve({
        system_id: newId,
        consumer_name: consumerName,
        status: 'active',
        origin: 'external',
        created_at: now,
      })
      // reserve 落 sync_state=pending、desired=0；markSynced 追平为 synced（desired 仍 0，不进 listPendingSync）。
      consumers.markSynced(cid, now)
      audit.log({
        actor: admin,
        action: 'import_external_consumer',
        target_type: 'system',
        target_id: newId,
        detail: { consumer_name: consumerName, system_code: code, name: input.name.trim() },
        created_at: now,
      })
      return newId
    })()
    return { id }
  }

  /**
   * 维护系统资料（单事务）：改名与/或整体替换负责人工号数组（负责人权威数据在 system_owners）。
   * 未传的字段不变；系统不存在 → BusinessRuleError；审计 action='update_system'。
   */
  updateSystemProfile(id: number, patch: { name?: string; owner_empnos?: string[] }, admin: string): void {
    const { db, systems, systemOwners, audit, clock } = this.deps
    const now = clock()
    db.transaction(() => {
      const system = systems.getById(id)
      if (!system) throw new BusinessRuleError(`系统不存在: ${id}`)
      if (patch.name !== undefined) {
        systems.updateProfile(id, { name: patch.name.trim() }, now)
      }
      if (patch.owner_empnos !== undefined) {
        systemOwners.replaceAll(id, patch.owner_empnos, now)
      }
      audit.log({
        actor: admin,
        action: 'update_system',
        target_type: 'system',
        target_id: id,
        detail: {
          name: patch.name !== undefined ? patch.name.trim() : undefined,
          owner_empnos: patch.owner_empnos,
        },
        created_at: now,
      })
    })()
  }

  /**
   * 审批通过（单事务）：以最新权限为准逐条校验全部明细（并发安全），任一不符 → 整体冲突回滚，
   * 不产生部分变更。通过后：确认系统(pending→active) → 首次批准生成并持久化唯一 Key(reserved→active)
   * → 逐条 upsert/revoke 当前权限并回写前后快照与权限版本 → 置申请 approved + 审计。
   * 事务提交后再 best-effort 触发统一同步；同步失败绝不回退已提交的审批决策。
   * Key 不随响应返回（走管理员保护接口按需查看）。
   */
  async approve(id: number, admin: string): Promise<ApproveResult> {
    const { db, systems, consumers, applications, items, grants, modelCatalog, audit, clock, sync } =
      this.deps
    const now = clock()

    const result = db.transaction((): ApproveResult => {
      const app = this.requirePending(applications.getById(id), `application ${id}`)
      const system = systems.getById(app.system_id)
      if (!system) throw new BusinessRuleError(`系统不存在: ${app.system_id}`)
      // 外部接入系统只读：正常路径下 submit/adminUpsertGrant/adminRevoke 均已拒绝，外部系统不会有申请单到达此处；
      // 仍显式兜底，使「外部系统永不产生权限变更」不变量在本地可验证，防未来新增申请创建路径遗漏守卫。
      if (system.origin === 'external') throw new BusinessRuleError(EXTERNAL_READONLY_MSG)
      const consumer = consumers.getBySystemId(app.system_id)
      if (!consumer) throw new BusinessRuleError('系统缺少预留消费者身份')
      const appItems = items.listByApplication(id)
      if (appItems.length === 0) throw new BusinessRuleError('申请无模型明细')
      if (app.request_type !== 'revoke' && system.status === 'disabled') {
        throw new BusinessRuleError('系统已停用，不能批准新增或续期申请')
      }

      // 阶段一：全部明细按当前状态校验（任一失败即抛，事务整体回滚）
      const plans: Plan[] = appItems.map((item) =>
        this.planItem(app.request_type, item, consumer.id, modelCatalog, grants),
      )

      // 阶段二：应用变更
      if (system.status === 'pending') systems.setStatus(system.id, 'active', now)
      let firstActivated = false
      if (consumer.status === 'reserved') {
        const credential = (this.deps.genCredential ?? generateCredential)()
        consumers.activate(consumer.id, {
          credential,
          credential_mask: maskCredential(credential),
          issued_at: now,
        })
        firstActivated = true
      }
      for (const p of plans) {
        const before: GrantSnapshot | null = p.current
          ? { status: p.current.status, expires_at: p.current.expires_at, version: p.current.version }
          : null
        const g =
          p.action === 'revoke'
            ? grants.revoke(consumer.id, p.item.model_id, { item_id: p.item.id, nowIso: now })
            : grants.upsertActive(consumer.id, p.item.model_id, {
                expires_at: p.expires_at,
                item_id: p.item.id,
                nowIso: now,
              })
        items.recordDecision(p.item.id, {
          before,
          after: { status: g.status, expires_at: g.expires_at, version: g.version },
          grant_version: g.version,
        })
      }
      applications.setDecision(id, 'approved', { decidedBy: admin, decidedAt: now })
      audit.log({
        actor: admin,
        action: 'approve',
        target_type: 'application',
        target_id: id,
        detail: {
          systemId: system.id,
          requestType: app.request_type,
          models: plans.map((p) => p.model.model_key),
          firstActivated,
        },
        created_at: now,
      })
      const c2 = consumers.getById(consumer.id)!
      return {
        applicationId: id,
        systemId: system.id,
        consumerName: c2.consumer_name,
        firstActivated,
        syncPending: true,
      }
    })()

    await this.triggerSync(admin, id)
    return result
  }

  /** 驳回：校验 pending → setDecision('rejected', reason) + 审计（单事务）。 */
  reject(id: number, admin: string, reason: string): void {
    const { db, applications, audit, clock } = this.deps
    const now = clock()
    db.transaction(() => {
      this.requirePending(applications.getById(id), `application ${id}`)
      applications.setDecision(id, 'rejected', {
        decidedBy: admin,
        decidedAt: now,
        rejectReason: reason,
      })
      audit.log({
        actor: admin,
        action: 'reject',
        target_type: 'application',
        target_id: id,
        detail: { reason },
        created_at: now,
      })
    })()
  }

  /**
   * 管理员紧急撤销单个模型权限：走同一授权变更路径，生成"管理员发起、已通过"的撤销单 + 明细 + 前后快照，
   * 立即置业务状态为 revoked，事务提交后触发同步移除网关准入。不绕过历史记录。
   */
  async adminRevoke(opts: {
    systemId: number
    model_id: number
    reason: string
    admin: string
  }): Promise<{ applicationId: number }> {
    const { db, systems, systemOwners, consumers, applications, items, grants, modelCatalog, audit, clock } =
      this.deps
    const now = clock()
    const appId = db.transaction((): number => {
      const system = systems.getById(opts.systemId)
      if (!system) throw new BusinessRuleError(`系统不存在: ${opts.systemId}`)
      if (system.origin === 'external') throw new BusinessRuleError(EXTERNAL_READONLY_MSG)
      const consumer = consumers.getBySystemId(opts.systemId)
      if (!consumer) throw new BusinessRuleError('系统缺少消费者身份')
      const model = modelCatalog.getById(opts.model_id)
      if (!model) throw new BusinessRuleError(`模型不存在: ${opts.model_id}`)
      const current = grants.getByConsumerAndModel(consumer.id, opts.model_id)
      if (!current || current.status !== 'active') {
        throw new BusinessRuleError(`模型 ${model.model_key} 当前无有效权限，无法撤销`)
      }
      const id = applications.insert(
        {
          system_id: opts.systemId,
          request_type: 'revoke',
          applicant_name: opts.admin,
          applicant_empno: '',
          scenario: '管理员紧急撤销',
          remark: opts.reason,
          initiated_by: 'admin',
          revoke_reason: opts.reason,
          system_snapshot: {
            system_code: system.system_code,
            name: system.name,
            owner_empnos: systemOwners.listBySystem(system.id),
          },
        },
        now,
      )
      const [itemId] = items.bulkInsert([
        { application_id: id, model_id: opts.model_id, requested_expires_at: null },
      ])
      const before: GrantSnapshot = {
        status: current.status,
        expires_at: current.expires_at,
        version: current.version,
      }
      const g = grants.revoke(consumer.id, opts.model_id, { item_id: itemId, nowIso: now })
      items.recordDecision(itemId, {
        before,
        after: { status: g.status, expires_at: g.expires_at, version: g.version },
        grant_version: g.version,
      })
      applications.setDecision(id, 'approved', { decidedBy: opts.admin, decidedAt: now })
      audit.log({
        actor: opts.admin,
        action: 'admin_revoke',
        target_type: 'application',
        target_id: id,
        detail: { systemId: opts.systemId, model: model.model_key, reason: opts.reason },
        created_at: now,
      })
      return id
    })()
    await this.triggerSync(opts.admin, appId)
    return { applicationId: appId }
  }

  /**
   * 管理员手动新增/改期单个模型权限（spec §6.1）：走同一授权变更路径，生成“管理员发起、已通过”
   * 的新增/续期单 + 明细 + 前后快照，不绕过历史记录。与申请审批的区别：不做“缩短到期”校验
   * （管理员可自由改期，含缩短/转长期）。消费者懒开通：无则预留，reserved 则首次生成并持久化唯一 Key。
   * 当前无有效权限→request_type=add；已有 active→request_type=renew。事务提交后 best-effort 触发同步。
   */
  async adminUpsertGrant(opts: {
    systemId: number
    model_id: number
    requested_expires_at?: string | null
    reason?: string
    admin: string
  }): Promise<{ applicationId: number; firstActivated: boolean }> {
    const { db, systems, systemOwners, consumers, applications, items, grants, modelCatalog, audit, clock, tz } =
      this.deps
    const now = clock()
    const result = db.transaction((): { id: number; firstActivated: boolean } => {
      const system = systems.getById(opts.systemId)
      if (!system) throw new BusinessRuleError(`系统不存在: ${opts.systemId}`)
      if (system.origin === 'external') throw new BusinessRuleError(EXTERNAL_READONLY_MSG)
      if (system.status === 'disabled') {
        throw new BusinessRuleError('系统已停用，不能新增或改期权限')
      }
      // 与 approve 对齐：pending 系统经管理员手动授权即视为确认启用，提升为 active。
      // 否则 grantPresence 会因 system.status!=='active' 判 absent → 同步把该消费者移出路由名单，
      // 形成「界面显示已同步、网关实际拒绝」的死授权（且已交付无效 Key）。
      if (system.status === 'pending') systems.setStatus(system.id, 'active', now)
      const model = modelCatalog.getById(opts.model_id)
      if (!model) throw new BusinessRuleError(`模型不存在: ${opts.model_id}`)
      if (!model.enabled) throw new BusinessRuleError(`模型已停用申请: ${model.model_key}`)
      if (!model.route_name) throw new BusinessRuleError(`模型未绑定有效路由，不能授权: ${model.model_key}`)

      const expires = normalizeExpiry(opts.requested_expires_at ?? null, tz)
      if (expires !== null && new Date(expires).getTime() <= new Date(now).getTime()) {
        throw new BusinessRuleError('到期日已过期，请选择今天以后的日期')
      }

      // 懒开通系统级消费者：无则预留本地身份；reserved 则首次生成并持久化唯一 Key。
      let consumer = consumers.getBySystemId(opts.systemId)
      let firstActivated = false
      if (!consumer) {
        const cid = consumers.reserve({
          system_id: opts.systemId,
          consumer_name: generateConsumerName(system.system_code, opts.systemId),
          created_at: now,
        })
        consumer = consumers.getById(cid)!
      }
      if (consumer.status === 'reserved') {
        const credential = (this.deps.genCredential ?? generateCredential)()
        consumers.activate(consumer.id, {
          credential,
          credential_mask: maskCredential(credential),
          issued_at: now,
        })
        firstActivated = true
      }

      const current = grants.getByConsumerAndModel(consumer.id, opts.model_id)
      const requestType: RequestType = current && current.status === 'active' ? 'renew' : 'add'

      const id = applications.insert(
        {
          system_id: opts.systemId,
          request_type: requestType,
          applicant_name: opts.admin,
          applicant_empno: '',
          scenario: '管理员手动调整',
          remark: opts.reason ?? '',
          initiated_by: 'admin',
          system_snapshot: {
            system_code: system.system_code,
            name: system.name,
            owner_empnos: systemOwners.listBySystem(system.id),
          },
        },
        now,
      )
      const [itemId] = items.bulkInsert([
        { application_id: id, model_id: opts.model_id, requested_expires_at: expires },
      ])
      const before: GrantSnapshot | null = current
        ? { status: current.status, expires_at: current.expires_at, version: current.version }
        : null
      const g = grants.upsertActive(consumer.id, opts.model_id, {
        expires_at: expires,
        item_id: itemId,
        nowIso: now,
      })
      items.recordDecision(itemId, {
        before,
        after: { status: g.status, expires_at: g.expires_at, version: g.version },
        grant_version: g.version,
      })
      applications.setDecision(id, 'approved', { decidedBy: opts.admin, decidedAt: now })
      audit.log({
        actor: opts.admin,
        action: 'admin_grant',
        target_type: 'application',
        target_id: id,
        detail: {
          systemId: opts.systemId,
          model: model.model_key,
          expires_at: expires,
          requestType,
        },
        created_at: now,
      })
      return { id, firstActivated }
    })()
    await this.triggerSync(opts.admin, result.id)
    return { applicationId: result.id, firstActivated: result.firstActivated }
  }

  /**
   * 系统停用（管理员，须填原因）：置系统 disabled，撤销网关消费者身份（markRevoked → 期望态"网关不存在该消费者"）。
   * 当前权限行业务状态保留（active 仍 active）——访问判定同时检查系统启用，故停用即不可访问；
   * 网关准入清理由统一同步服务按 revoked 消费者执行。历史与本地身份全部保留。
   */
  async disableSystem(systemId: number, admin: string, reason: string): Promise<void> {
    const { db, systems, consumers, audit, clock } = this.deps
    if (!reason || !reason.trim()) throw new BusinessRuleError('停用系统必须填写原因')
    const now = clock()
    let external = false
    db.transaction(() => {
      const system = systems.getById(systemId)
      if (!system) throw new BusinessRuleError(`系统不存在: ${systemId}`)
      if (system.status === 'disabled') throw new InvalidStateError(`system ${systemId} 已停用`)
      external = system.origin === 'external'
      systems.setStatus(systemId, 'disabled', now, reason.trim())
      // 外部接入系统只读：仅本地停用，绝不 markRevoked（否则同步会把外部消费者移出网关、打断其业务）。
      const consumer = consumers.getBySystemId(systemId)
      if (!external && consumer && consumer.status !== 'revoked') consumers.markRevoked(consumer.id)
      audit.log({
        actor: admin,
        action: 'disable_system',
        target_type: 'system',
        target_id: systemId,
        detail: { reason: reason.trim(), consumerId: consumer?.id ?? null, origin: system.origin },
        created_at: now,
      })
    })()
    if (!external) await this.triggerSync(admin, systemId, 'system')
  }

  /**
   * 系统恢复（管理员）：置系统 active，复用原身份与 Key（revoked→active，reactivate → 期望态"网关重新开通"）。
   * 不改动权限行：仍有效（active 且未到期）的权限由统一同步服务重新下发；已到期/已撤销的权限不复活。
   */
  async restoreSystem(systemId: number, admin: string): Promise<void> {
    const { db, systems, consumers, audit, clock } = this.deps
    const now = clock()
    let external = false
    db.transaction(() => {
      const system = systems.getById(systemId)
      if (!system) throw new BusinessRuleError(`系统不存在: ${systemId}`)
      if (system.status !== 'disabled') throw new InvalidStateError(`system ${systemId} 未处于停用状态`)
      external = system.origin === 'external'
      systems.setStatus(systemId, 'active', now, null)
      // 外部接入系统只读：仅本地恢复，不 reactivate（其身份从未被 markRevoked）、不触发同步。
      const consumer = consumers.getBySystemId(systemId)
      if (!external && consumer && consumer.status === 'revoked') consumers.reactivate(consumer.id)
      audit.log({
        actor: admin,
        action: 'restore_system',
        target_type: 'system',
        target_id: systemId,
        detail: { consumerId: consumer?.id ?? null, origin: system.origin },
        created_at: now,
      })
    })()
    if (!external) await this.triggerSync(admin, systemId, 'system')
  }

  /** 逐条明细按当前权限状态生成执行计划；不符规则即抛 BusinessRuleError（触发整单回滚）。 */
  private planItem(
    requestType: RequestType,
    item: ApplicationItemRow,
    consumerId: number,
    modelCatalog: ModelCatalogRepo,
    grants: GrantRepo,
  ): Plan {
    const model = modelCatalog.getById(item.model_id)
    if (!model) throw new BusinessRuleError(`模型不存在: ${item.model_id}`)
    const current = grants.getByConsumerAndModel(consumerId, item.model_id)

    if (requestType === 'revoke') {
      if (!current || current.status !== 'active') {
        throw new BusinessRuleError(`模型 ${model.model_key} 当前无有效权限，无法撤销`)
      }
      return { item, model, current, action: 'revoke', expires_at: null }
    }

    // add / renew 共同前置：模型须仍接受新申请且绑定路由
    if (!model.enabled) throw new BusinessRuleError(`模型已停用申请: ${model.model_key}`)
    if (!model.route_name) throw new BusinessRuleError(`模型未绑定有效路由，不能申请: ${model.model_key}`)

    if (requestType === 'add') {
      if (current && current.status === 'active') {
        throw new BusinessRuleError(`模型 ${model.model_key} 已有有效权限，请改用续期`)
      }
      return { item, model, current, action: 'upsert', expires_at: item.requested_expires_at }
    }

    // renew：当前须为有效限期权限，新到期严格晚于旧值（或转长期）；不允许缩短；长期无需续期。
    if (!current || current.status !== 'active') {
      throw new BusinessRuleError(`模型 ${model.model_key} 当前无有效权限，无法续期（请改用新增）`)
    }
    if (current.expires_at === null) {
      throw new BusinessRuleError(`模型 ${model.model_key} 为长期权限，无需续期`)
    }
    const newExp = item.requested_expires_at
    if (newExp !== null && new Date(newExp).getTime() <= new Date(current.expires_at).getTime()) {
      throw new BusinessRuleError(`模型 ${model.model_key} 续期到期必须严格晚于当前到期时间`)
    }
    return { item, model, current, action: 'upsert', expires_at: newExp }
  }

  /** 事务提交后触发统一同步：best-effort，失败仅审计不抛，绝不回退已提交的业务决策。 */
  private async triggerSync(actor: string, targetId: number, targetType: 'application' | 'system' = 'application'): Promise<void> {
    const { sync, audit, clock } = this.deps
    try {
      await sync.trigger(actor)
    } catch (err) {
      audit.log({
        actor,
        action: 'sync_failed',
        target_type: targetType,
        target_id: targetId,
        detail: { phase: 'post_commit_trigger', error: String((err as Error)?.message ?? err) },
        created_at: clock(),
      })
    }
  }

  private requirePending(app: ApplicationRow | undefined, label: string): ApplicationRow {
    if (!app) throw new InvalidStateError(`${label} not found`)
    if (app.status !== 'pending') throw new InvalidStateError(`${label} is not pending (status=${app.status})`)
    return app
  }

  private requirePendingSystemRequest(req: SystemRequestRow | undefined, label: string): SystemRequestRow {
    if (!req) throw new InvalidStateError(`${label} not found`)
    if (req.status !== 'pending') throw new InvalidStateError(`${label} is not pending (status=${req.status})`)
    return req
  }
}
