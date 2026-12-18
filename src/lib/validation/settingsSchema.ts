/**
 * 平台设置项的共享校验 schema：管理端写路径（PUT /api/admin/settings）与前端表单复用同一份规则。
 */
import { z } from 'zod'

/** app_settings 中存放 Higress 网关地址（用户端 CURL 示例使用）的键名。 */
export const GATEWAY_URL_SETTING_KEY = 'higress_gateway_url'

/** 网关地址：合法 http(s) URL；null/空串 = 未配置（用户端改为由用户自行填写）。 */
/** 用户端「我的系统」弹层复用本 schema 校验用户自填的网关地址。 */
export const gatewayUrlSchema = z
  .string()
  .trim()
  .refine((v) => v === '' || /^https?:\/\/\S+$/.test(v), '网关地址须为 http(s):// 开头的合法 URL')
  .transform((v) => (v === '' ? null : v.replace(/\/+$/, '')))
  .nullable()

/** PUT /api/admin/settings 入参。 */
export const updateSettingsSchema = z.object({
  gateway_url: gatewayUrlSchema.nullable().optional(),
})

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>
