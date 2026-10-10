import { SignJWT, jwtVerify } from 'jose'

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

/**
 * 管理员登录：账号密码匹配则签发 HS256 JWT（sub=username，12h 过期），否则返回 null。
 * 单一管理员，凭据来自配置（Secret 注入）。
 */
export async function login(username: string, password: string, cfg: LoginConfig): Promise<string | null> {
  if (username !== cfg.adminUsername || password !== cfg.adminPassword) return null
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
