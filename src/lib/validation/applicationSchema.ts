/**
 * 申请提交的共享校验 schema（方案§7）：前端表单与服务端 /api/applications 复用同一份规则，
 * 保证前后端一致校验；服务端仍会做最终校验（到期日未来性、模型可用性、系统编码唯一），不可省略。
 *
 * 形状对齐 ApplicationService.SubmitInput：一张申请归属一个系统（system_id 或 new_system 二选一），
 * 含一种 request_type 与一组模型明细（各自可申请不同到期日，null=长期）。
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

/** 新系统建档资料（首次申请随单提交，管理员核实后建档）。 */
export const newSystemSchema = z.object({
  system_code: z.string().trim().min(1, '系统编码必填').max(64, '系统编码过长'),
  name: z.string().trim().min(1, '系统名称必填').max(100, '系统名称过长'),
  owner_name: z.string().trim().min(1, '负责人必填').max(100, '负责人过长'),
  owner_empno: z.string().trim().min(1, '负责人工号必填').max(100, '负责人工号过长'),
})

/** 单条模型明细：model_id 引用 model_catalog 主键，requested_expires_at 可空（长期）。 */
export const submitItemSchema = z.object({
  model_id: z.number().int().positive('model_id 必须是正整数'),
  requested_expires_at: dateOnly.optional(),
})

export const submitApplicationSchema = z
  .object({
    system_id: z.number().int().positive().optional(),
    new_system: newSystemSchema.optional(),
    request_type: requestTypeEnum,
    applicant_name: z.string().trim().min(1, 'applicant_name 必填').max(100, 'applicant_name 过长'),
    applicant_empno: z.string().trim().min(1, 'applicant_empno 必填').max(100, 'applicant_empno 过长'),
    scenario: z.string().trim().min(1, 'scenario 必填').max(2000, 'scenario 过长'),
    remark: z.string().max(2000, 'remark 过长').optional(),
    items: z.array(submitItemSchema).min(1, '至少选择一个模型'),
  })
  .refine((v) => (v.system_id != null) !== (v.new_system != null), {
    message: '必须二选一：已有系统 system_id 或新系统资料 new_system',
  })

/** 解析后的提交输入类型（结构对齐 ApplicationService.SubmitInput）。 */
export type SubmitApplicationInput = z.infer<typeof submitApplicationSchema>
