import { randomBytes } from 'node:crypto'

/**
 * 32 字符字母表：A-Z 去掉易混的 I、O，加数字 2-9（排除 0、1）。
 * 天然不含 0/O/1/l/I，适合人工抄录、口头传递的申请短码。
 * 恰好 32 个字符，`byte % 32` 无取模偏置（256 能被 32 整除）。
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** 生成不可预测的 8 位申请短码（用于申请人免登查状态）。 */
export function generateApplyCode(len = 8): string {
  const bytes = randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length]
  return out
}
