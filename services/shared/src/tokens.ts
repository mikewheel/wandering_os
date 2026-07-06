import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export interface TokenEntry {
  /** hex sha256 of the token */
  hash: string
  role: 'owner' | 'friend'
  label?: string
  /** ISO 8601 mint time. Optional so entries minted before this field stay valid. */
  createdAt?: string
  /** ISO 8601 expiry; once reached, verifyToken ignores the entry. Omit = never expires. */
  expiresAt?: string
}

/** 32 bytes of entropy, base64url (PRD §16.8). */
export function mintToken(): string {
  return randomBytes(32).toString('base64url')
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * True once `expiresAt` (if set) is at or before `now`. A malformed `expiresAt`
 * is treated as expired — fail closed rather than honour an unparseable date.
 */
export function isExpired(entry: TokenEntry, now: number = Date.now()): boolean {
  if (!entry.expiresAt) return false
  const at = Date.parse(entry.expiresAt)
  if (Number.isNaN(at)) return true
  return at <= now
}

/**
 * Constant-time comparison of the presented token's hash against the stored set.
 * Expired entries never match (checked before the compare — expiry is a property
 * of the stored entry, not of the presented secret, so this leaks nothing).
 */
export function verifyToken(
  token: string | undefined,
  entries: TokenEntry[],
  now: number = Date.now(),
): TokenEntry | null {
  if (!token) return null
  const presented = Buffer.from(hashToken(token), 'hex')
  let match: TokenEntry | null = null
  for (const entry of entries) {
    if (isExpired(entry, now)) continue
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
