import { randomBytes } from 'node:crypto'

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/**
 * 系统级不可变消费者名：`agent-<slug>`，slug 由 system_code 归一化派生。
 * 与旧实现（内嵌 applicationId）不同，此名只随系统编码固定，创建一次后不变，
 * 不随申请、系统改名或同步重试变化——保证「一个系统一个稳定网关身份、一份 Key」。
 * system_code 已在上游归一化为大写字母数字/分隔符，slug 转小写、非 [a-z0-9] 折 '-'。
 * 纯符号（slug 为空）时回退 `agent-sys-<systemId>`（调用方传入 systemId 兜底）。
 */
export function generateConsumerName(systemCode: string, systemId?: number): string {
  const slug = (systemCode || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '')
  if (slug) return `agent-${slug}`
  return systemId != null ? `agent-sys-${systemId}` : 'agent-unknown'
}

/** 生成 `sk-` + 32 位 base62 随机凭证。Key 只在首次批准事务中生成一次。 */
export function generateCredential(): string {
  const bytes = randomBytes(32)
  let out = ''
  for (let i = 0; i < 32; i++) out += B62[bytes[i] % B62.length]
  return `sk-${out}`
}

/** 掩码：`sk-****` + 后 4 位（列表/公开路径展示；明文另存 consumers.credential）。 */
export function maskCredential(cred: string): string {
  return `sk-****${cred.slice(-4)}`
}

/**
 * 归一化申请到期日 → UTC ISO；null 表示长期（不设到期）。
 * - null → null（长期）
 * - 'YYYY-MM-DD' → 当天 23:59:59(tz) 转 UTC（与旧 computeExpiresAt 的 short 分支一致）
 * - 完整 ISO → 归一化到 UTC
 * 非法值抛错（在事务的任何网关副作用前校验）。
 */
export function normalizeExpiry(raw: string | null | undefined, tz: string): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const guess = new Date(`${raw}T23:59:59Z`)
    if (Number.isNaN(guess.getTime())) throw new Error(`invalid expiry date: ${raw}`)
    const offset = tzOffsetMs(guess, tz)
    return new Date(guess.getTime() - offset).toISOString()
  }
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) throw new Error(`invalid expiry datetime: ${raw}`)
  return d.toISOString()
}

/** 返回给定 instant 在 tz 下的偏移毫秒数（local - utc）。 */
function tzOffsetMs(instant: Date, tz: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const p: Record<string, string> = {}
  for (const part of dtf.formatToParts(instant)) {
    if (part.type !== 'literal') p[part.type] = part.value
  }
  const asUTC = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour) % 24,
    Number(p.minute),
    Number(p.second),
  )
  return asUTC - instant.getTime()
}
