import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export interface TokenEntry {
  /** hex sha256 of the token */
  hash: string
  role: 'owner' | 'friend'
  label?: string
}

/** 32 bytes of entropy, base64url (PRD §16.8). */
export function mintToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Constant-time comparison of the presented token's hash against the stored set. */
export function verifyToken(token: string | undefined, entries: TokenEntry[]): TokenEntry | null {
  if (!token) return null
  const presented = Buffer.from(hashToken(token), 'hex')
  let match: TokenEntry | null = null
  for (const entry of entries) {
    let stored: Buffer
    try {
      stored = Buffer.from(entry.hash, 'hex')
    } catch {
      continue
    }
    if (stored.length === presented.length && timingSafeEqual(stored, presented)) {
      match = entry
    }
  }
  return match
}

/** Bearer token from headers, falling back to `?token=` for header-less MCP clients (PRD §7.1). */
export function bearerFrom(
  headers: Record<string, string | undefined>,
  query?: Record<string, string | undefined>,
): string | undefined {
  const raw = headers.authorization ?? headers.Authorization
  const match = raw?.match(/^Bearer\s+(.+)$/i)
  if (match) return match[1]
  return query?.token
}
