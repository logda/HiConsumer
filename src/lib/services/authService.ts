import { SignJWT, jwtVerify } from 'jose'
import { createHash, timingSafeEqual } from 'node:crypto'

export interface LoginConfig {
  adminUsername: string
  adminPassword: string
  jwtSecret: string
}

export interface TokenPayload {
  sub: string
}

function encode(secret: string): Uint8Array {
  return new TextEncoder().encode(secret)
}

/** 定长哈希后做恒定时间比较，避免凭据比较的时序侧信道（timingSafeEqual 要求等长）。 */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

/**
 * 管理员登录：账号密码匹配则签发 HS256 JWT（sub=username，12h 过期），否则返回 null。
 * 单一管理员，凭据来自配置（Secret 注入）。
 */
export async function login(username: string, password: string, cfg: LoginConfig): Promise<string | null> {
  // 防御性校验：凭据/密钥未配置时抛出清晰的配置错误，避免静默比对或签发无效令牌
  if (!cfg.adminPassword || !cfg.jwtSecret) {
    throw new Error('ADMIN_PASSWORD 或 JWT_SECRET 环境变量必须配置（登录凭据/签名密钥缺失）')
  }
  // 两项比较均先执行再合并，避免短路造成的时序差异
  const okUser = safeEqual(username, cfg.adminUsername)
  const okPass = safeEqual(password, cfg.adminPassword)
  if (!okUser || !okPass) return null
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(username)
    .setIssuedAt()
    .setExpirationTime('12h')
    .sign(encode(cfg.jwtSecret))
}

/** 校验 JWT；无效/过期/签名不符 → null。 */
export async function verifyToken(token: string, secret: string): Promise<TokenPayload | null> {
  try {
    const { payload } = await jwtVerify(token, encode(secret), { algorithms: ['HS256'] })
    return { sub: String(payload.sub ?? '') }
  } catch {
    return null
  }
}
