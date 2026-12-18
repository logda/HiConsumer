/**
 * 申请提交的共享校验 schema（方案§7）：前端表单与服务端 /api/applications 复用同一份规则，
 * 保证前后端一致校验；服务端仍会做最终校验（到期日未来性、模型可用性、系统编码唯一），不可省略。
 *
 * 形状对齐 ApplicationService.SubmitInput：一张申请归属一个已有系统（system_id 必填；
 * 新系统建档已收归管理端，申请门户不再随单建档），含一种 request_type 与一组模型明细（各自可申请不同到期日，null=长期）。
 */
import { z } from 'zod'

/** 申请类型：与 DB RequestType 对齐（新增/续期/撤销，一单一种）。 */
export const requestTypeEnum = z.enum(['add', 'renew', 'revoke'])

/**
 * 到期日：null/缺省=长期；否则严格 YYYY-MM-DD，并回环校验拒绝 2027-02-30 这类被 JS 归一化的伪日期。
 * 「必须晚于当前」的未来性校验依赖 now/tz，放在服务端路由做（见 /api/applications POST）。
 */
const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '到期日必须是 YYYY-MM-DD 格式')
  .refine((s) => {
    const t = Date.parse(`${s}T00:00:00Z`)
    return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s
  }, '非法日期')
  .nullable()

/**
 * 新系统建档资料（管理端建档复用；申请门户不再随单提交）。
 * 全链路只用工号（姓名退场）：负责人为工号数组，至少一名。
 */
export const newSystemSchema = z.object({
  system_code: z.string().trim().min(1, '系统编码必填').max(64, '系统编码过长'),
  name: z.string().trim().min(1, '系统名称必填').max(100, '系统名称过长'),
  owner_empnos: z
    .array(z.string().trim().min(1, '负责人工号必填').max(100, '负责人工号过长'))
    .min(1, '至少一名负责人')
    .max(20, '负责人数量过多'),
})

/** 单条模型明细：model_id 引用 model_catalog 主键，requested_expires_at 可空（长期）。 */
export const submitItemSchema = z.object({
  model_id: z.number().int().positive('model_id 必须是正整数'),
  requested_expires_at: dateOnly.optional(),
})

export const submitApplicationSchema = z.object({
  system_id: z.number().int().positive('必须选择已有系统'),
  request_type: requestTypeEnum,
  // 申请人不再随单提交：工号由网关身份（requireUser）在服务端注入，姓名退场。
  // 旧客户端遗留的 applicant_name/applicant_empno 字段会被 Zod 默认 strip 剥离。
  scenario: z.string().trim().min(1, 'scenario 必填').max(2000, 'scenario 过长'),
  remark: z.string().max(2000, 'remark 过长').optional(),
  items: z.array(submitItemSchema).min(1, '至少选择一个模型'),
})

/** 解析后的提交输入类型（结构对齐 ApplicationService.SubmitInput）。 */
export type SubmitApplicationInput = z.infer<typeof submitApplicationSchema>

/**
 * 管理员手动新增/改期单模型权限的入参（POST /api/admin/systems/[id]/grants）。
 * 复用申请侧同一 dateOnly 规则（严格 YYYY-MM-DD + 回环校验拒绝 2027-02-30 这类伪日期），
 * 保证管理端写路径与申请写路径对到期日的校验口径一致；reason 有界（对齐 remark ≤2000）。
 * requested_expires_at：null/缺省=长期；否则严格日期字符串。未来性校验仍在服务端做。
 */
export const adminGrantSchema = z.object({
  model_id: z.number().int().positive('model_id 必须是正整数'),
  requested_expires_at: dateOnly.optional(),
  reason: z.string().max(2000, 'reason 过长').optional(),
})

/** 解析后的管理员授权入参类型。 */
export type AdminGrantInput = z.infer<typeof adminGrantSchema>

/**
 * 外部消费者认领建档入参（POST /api/admin/external-consumers/import）。
 * 复用建档系统字段（newSystemSchema.shape），额外要求 consumer_name —— 必须与 Higress
 * 上的消费者名（== Prometheus ai_consumer 标签）精确一致，故不套用平台 agent-<slug> 生成规则。
 * consumer_name 唯一性、system_code 归一化后唯一性由服务端最终校验。
 */
export const externalImportSchema = z.object({
  consumer_name: z.string().trim().min(1, 'consumer_name 必填').max(100, 'consumer_name 过长'),
  ...newSystemSchema.shape,
})

/** 解析后的外部消费者导入入参类型（结构对齐 ApplicationService.importExternalConsumer）。 */
export type ExternalImportInput = z.infer<typeof externalImportSchema>

/**
 * 用户提交新建系统申请的入参（POST /api/me/system-requests）。
 * 复用建档系统字段（newSystemSchema.shape），附申请理由（有界，对齐 remark ≤2000）。
 * 提交人工号由网关身份（requireUser）在服务端注入，schema 不含身份字段。
 */
export const systemRequestSchema = z.object({
  ...newSystemSchema.shape,
  reason: z.string().trim().max(2000, 'reason 过长').optional(),
})

/** 解析后的系统申请提交类型（结构对齐 ApplicationService.submitSystemRequest）。 */
export type SystemRequestInput = z.infer<typeof systemRequestSchema>

/** 管理员驳回系统申请的入参（POST /api/admin/system-requests/[id]/reject）：驳回原因必填。 */
export const rejectSystemRequestSchema = z.object({
  reason: z.string().trim().min(1, '驳回原因必填').max(2000, 'reason 过长'),
})
