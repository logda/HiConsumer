import { randomBytes } from 'node:crypto'
import type { ConsumersRepo, ConsumerRow } from '../db/consumers.repo'
import type { AuditRepo } from '../db/audit.repo'
import type { ApplicationRow } from '../db/applications.repo'
import { ConsumerConflictError } from '../higress/consoleClient'
import { computeExpiresAt } from '../time'

/** ConsumerService 仅需 Console 的建/删/查能力，用端口隔离便于测试注入 stub。 */
export interface ConsolePort {
  createConsumer(p: { name: string; credential: string }): Promise<void>
  deleteConsumer(name: string): Promise<void>
  /** 按名查询；不存在 → undefined（Ruling#11 签发前重名预检用）。 */
  getConsumer(name: string): Promise<unknown | undefined>
}

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/**
 * 确定性生成 consumer 名：`agent-<slug>-<applicationId>`。
 * slug = businessSystem 转小写、非 [a-z0-9] 转 '-'、折叠并去首尾 '-'、截断 24 位。
 * 纯中文等无 ASCII 字母数字时 slug 为空 → 回退 `agent-<applicationId>`（保证确定性且合法）。
 */
export function generateConsumerName(applicationId: number, businessSystem: string): string {
  const slug = (businessSystem || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/g, '')
  return slug ? `agent-${slug}-${applicationId}` : `agent-${applicationId}`
}

/** 生成 `sk-` + 32 位 base62 随机凭证。 */
export function generateCredential(): string {
  const bytes = randomBytes(32)
  let out = ''
  for (let i = 0; i < 32; i++) out += B62[bytes[i] % B62.length]
  return `sk-${out}`
}

/** 掩码：`sk-****` + 后 4 位（明文绝不落库）。 */
export function maskCredential(cred: string): string {
  return `sk-****${cred.slice(-4)}`
}

export interface ConsumerServiceDeps {
  consumers: ConsumersRepo
  audit: AuditRepo
  console: ConsolePort
  clock: () => string
  tz: string
}

export interface IssueResult {
  consumerName: string
  credential: string
}

export class ConsumerService {
  constructor(private deps: ConsumerServiceDeps) {}

  /**
   * 签发：确定性算 name → 防重复发放预检 → 生成 credential → console.createConsumer
   * （遇 ConsumerConflictError 先 delete 再 create 自愈一次）→ 成功后落库 active + 审计。
   * create 失败：不写 consumer 行、审计 sync_failed、向上抛错。明文仅此处返回一次。
   */
  async issue(app: ApplicationRow): Promise<IssueResult> {
    const { consumers, audit, console, clock, tz } = this.deps
    if (consumers.getByApplicationId(app.id)) {
      throw new Error(`application ${app.id} already has a consumer issued`)
    }
    const name = generateConsumerName(app.id, app.business_system)
    const credential = generateCredential()
    // 先算后变：到期时刻的计算/校验必须在任何网关副作用之前，
    // 否则 create 成功后再抛错会留下网关有、DB 无的僵尸凭证。
    const expiresAt = computeExpiresAt(app.validity_type, app.valid_to, tz)
    const payload = { name, credential }

    try {
      // 签发前重名预检（Ruling#11）：Console addOrUpdate 对已存在 name 静默 upsert（不返回 409），
      // 无法靠 409 检测重名。consumer_name 内嵌全局唯一 app.id（见 generateConsumerName），故网关上
      // 同名只可能是本系统上次签发中断遗留的孤儿（DB 无记录，已被上方 getByApplicationId 排除）——
      // 审计留痕后继续，由下方 create 幂等替换。不硬抛：硬抛会阻断「崩溃后重试同一 app」的合法自愈。
      if (await console.getConsumer(name)) {
        audit.log({
          actor: 'system',
          action: 'name_conflict',
          target_type: 'application',
          target_id: app.id,
          detail: { consumerName: name, note: '网关已存在同名 consumer（多为上次签发中断的孤儿），将替换' },
          created_at: clock(),
        })
      }
      try {
        await console.createConsumer(payload)
      } catch (err) {
        if (err instanceof ConsumerConflictError) {
          // 自愈：先删可能残留的同名 consumer，再建一次
          await console.deleteConsumer(name)
          await console.createConsumer(payload)
        } else {
          throw err
        }
      }
    } catch (err) {
      audit.log({
        actor: 'system',
        action: 'sync_failed',
        target_type: 'application',
        target_id: app.id,
        detail: { phase: 'issue', consumerName: name, error: String((err as Error)?.message ?? err) },
        created_at: clock(),
      })
      throw err
    }

    // 落库；若失败则回滚网关 consumer，避免留下「网关有/DB 无」的匿名永久凭证（Accepted residual#1）。
    // 回滚后重试签发时上方预检将查无同名 → 干净重建，自愈路径不受影响。
    try {
      consumers.insert({
        application_id: app.id,
        consumer_name: name,
        credential_mask: maskCredential(credential),
        validity_type: app.validity_type,
        status: 'active',
        issued_at: clock(),
        expires_at: expiresAt,
        higress_synced: 1,
      })
    } catch (err) {
      await console.deleteConsumer(name).catch(() => {})
      audit.log({
        actor: 'system',
        action: 'orphan_rolled_back',
        target_type: 'application',
        target_id: app.id,
        detail: { consumerName: name, error: String((err as Error)?.message ?? err) },
        created_at: clock(),
      })
      throw err
    }
    const row = consumers.getByApplicationId(app.id)!
    audit.log({
      actor: 'system',
      action: 'issue',
      target_type: 'consumer',
      target_id: row.id,
      detail: { applicationId: app.id, consumerName: name, expiresAt: row.expires_at },
      created_at: clock(),
    })
    return { consumerName: name, credential }
  }

  /** 主动吊销：删 console consumer → 置 revoked + 审计；失败保持 active + 审计 sync_failed + 抛错。 */
  async revoke(consumerId: number, actor: string): Promise<void> {
    const c = this.deps.consumers.getById(consumerId)
    if (!c) throw new Error(`consumer ${consumerId} not found`)
    await this.deleteAndSet(c, 'revoked', 'revoke', actor)
  }

  /** 到期失效（Reaper 调用）：删 console consumer → 置 expired + 审计；失败保持 active + 抛错。 */
  async expire(consumer: ConsumerRow, actor: string): Promise<void> {
    await this.deleteAndSet(consumer, 'expired', 'expire', actor)
  }

  /** 续期：仅改 expires_at + 审计，不调 console（credential 不变，网关无需改动）。 */
  renew(consumerId: number, newExpiresAt: string | null, actor: string): void {
    const { consumers, audit, clock } = this.deps
    consumers.updateExpiresAt(consumerId, newExpiresAt)
    audit.log({
      actor,
      action: 'renew',
      target_type: 'consumer',
      target_id: consumerId,
      detail: { expiresAt: newExpiresAt },
      created_at: clock(),
    })
  }

  private async deleteAndSet(
    c: ConsumerRow,
    status: 'expired' | 'revoked',
    action: 'expire' | 'revoke',
    actor: string,
  ): Promise<void> {
    const { consumers, audit, console, clock } = this.deps
    try {
      await console.deleteConsumer(c.consumer_name) // 404 已被客户端吞成成功
    } catch (err) {
      audit.log({
        actor,
        action: 'sync_failed',
        target_type: 'consumer',
        target_id: c.id,
        detail: { phase: action, error: String((err as Error)?.message ?? err) },
        created_at: clock(),
      })
      throw err
    }
    consumers.setStatus(c.id, status, clock())
    audit.log({
      actor,
      action,
      target_type: 'consumer',
      target_id: c.id,
      detail: { consumerName: c.consumer_name },
      created_at: clock(),
    })
  }
}
