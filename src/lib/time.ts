/**
 * 时间与有效期计算。所有对外时刻均为 UTC ISO8601。
 * 时区换算使用 Node 内置 Intl（支持任意 IANA 时区，含 DST），无需第三方依赖。
 */

export function nowUtcIso(): string {
  return new Date().toISOString()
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

/**
 * 计算到期时刻（UTC ISO）。
 * - long → null（永不过期，Reaper 跳过）
 * - short + 日期(YYYY-MM-DD) → 当天 23:59:59(tz) 转 UTC
 * - short + 完整 ISO → 归一化到 UTC
 */
export function computeExpiresAt(
  validityType: 'long' | 'short',
  validTo: string | null,
  tz: string,
): string | null {
  if (validityType === 'long') return null
  if (!validTo) throw new Error('short validity requires validTo')
  if (/^\d{4}-\d{2}-\d{2}$/.test(validTo)) {
    const guess = new Date(`${validTo}T23:59:59Z`)
    const offset = tzOffsetMs(guess, tz)
    return new Date(guess.getTime() - offset).toISOString()
  }
  return new Date(validTo).toISOString()
}

/** expiresAt 为 null（长期）永不过期；否则比较时刻。 */
export function isExpired(expiresAt: string | null, nowIso: string): boolean {
  if (expiresAt === null) return false
  return new Date(expiresAt).getTime() <= new Date(nowIso).getTime()
}
