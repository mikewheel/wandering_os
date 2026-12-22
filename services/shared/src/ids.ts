import { createHash } from 'node:crypto'
import { ulid } from 'ulid'
import { SEQ_RE } from './schema.js'

/**
 * Deterministic UUID from sha256(input) — RFC 9562 v8 layout. Used to
 * synthesize idempotency keys for legacy payloads without ids (PRD §3.2) and
 * for retro-imported photos (`uuidFrom(sha256(fileBytes))`, PRD §10.1), where
 * re-running an import must be a no-op.
 */
export function uuidFromSha256(input: string | Uint8Array): string {
  const digest = createHash('sha256').update(input).digest()
  const b = digest.subarray(0, 16)
  b[6] = (b[6]! & 0x0f) | 0x80 // version 8: custom/deterministic
  b[8] = (b[8]! & 0x3f) | 0x80 // variant 10xx
  const hex = Buffer.from(b).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * The eventId of the responder's reply to a question, derived from the
 * question's eventId: a repeated bot job produces the same reply, and a delete
 * of the question finds the reply by this id when nothing else links the two.
 */
export const botReplyIdFor = (questionEventId: string): string =>
  uuidFromSha256(`bot-reply:${questionEventId}`)

/** Server-assigned receipt ULID: Inbox cursors + tie-breaking (PRD §3.4). */
export function newSeq(time?: number): string {
  return time === undefined ? ulid() : ulid(time)
}

export function isSeq(s: string): boolean {
  return SEQ_RE.test(s)
}
