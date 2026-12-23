import { newSeq, type Envelope } from '@wos/shared'
import type { WebWriter } from '../src/core.js'

let seqCounter = 0

/** Envelope factory: monotonically-increasing seq mimics receipt order. */
export function makeEnvelope(
  partial: Partial<Envelope> & { eventId: string },
): Envelope {
  seqCounter += 1
  return {
    schema: 1,
    type: 'note',
    createdAt: '2026-06-26T16:30:00.000Z',
    tzOffsetMin: -420,
    tripId: null,
    streamSessionId: null,
    text: null,
    meta: {},
    seq: newSeq(1_751_500_000_000 + seqCounter * 1000),
    receivedAt: '2026-07-02T09:00:00.000Z',
    ...partial,
  }
}

export const eid = (n: number): string =>
  `0197eb00-0000-4000-8000-${String(n).padStart(12, '0')}`

/** ISO timestamp `sec` seconds after the base instant. */
export const at = (sec: number, base = Date.parse('2026-06-26T16:30:00.000Z')): string =>
  new Date(base + sec * 1000).toISOString()

/** ~1 m of latitude in degrees (IUGG mean radius, matches haversineMeters). */
export const LAT_DEG_PER_M = 180 / (Math.PI * 6_371_008.8)

/** Offset a point due north by `m` meters — haversine-exact for latitude moves. */
export const north = (lat: number, m: number): number => lat + m * LAT_DEG_PER_M

export interface MemoryWebWriter extends WebWriter {
  /** every write in order — duplicates visible */
  puts: { key: string; body: unknown; cacheControl: string }[]
  /** every deletePrefix call in order */
  deletes: string[]
  /** last write per key */
  files: Map<string, unknown>
  /** monotonic per-key version — the in-memory stand-in for the S3 ETag */
  versions: Map<string, number>
}

export function memoryWebWriter(): MemoryWebWriter {
  const puts: MemoryWebWriter['puts'] = []
  const deletes: string[] = []
  const files = new Map<string, unknown>()
  const versions = new Map<string, number>()
  const record = (key: string, body: unknown, cacheControl: string) => {
    puts.push({ key, body: structuredClone(body), cacheControl })
    files.set(key, structuredClone(body))
    versions.set(key, (versions.get(key) ?? 0) + 1)
  }
  return {
    puts,
    deletes,
    files,
    versions,
    async putJson(key, body, cacheControl) {
      record(key, body, cacheControl)
    },
    async getJson(key) {
      const body = files.get(key)
      return body === undefined ? null : structuredClone(body)
    },
    async deletePrefix(prefix) {
      deletes.push(prefix)
      let removed = 0
      for (const key of [...files.keys()]) {
        if (key.startsWith(prefix)) {
          files.delete(key)
          removed += 1
        }
      }
      return removed
    },
    async deleteKeys(keys) {
      for (const key of keys) files.delete(key)
    },
    async getJsonWithEtag(key) {
      if (!files.has(key)) return null
      return { body: structuredClone(files.get(key)), etag: String(versions.get(key)) }
    },
    async putJsonIf(key, body, cacheControl, etag) {
      const current = files.has(key) ? String(versions.get(key)) : null
      if (current !== etag) return false // lost the conditional-write race
      record(key, body, cacheControl)
      return true
    },
  }
}

/**
 * The writer with `rivalWrite` run once, right after the first read of `key`:
 * another writer lands between that read and the write that follows it. A
 * conditional write loses, reads again and merges. A plain read and write
 * reverts the rival.
 */
export function interleaving(
  writer: MemoryWebWriter,
  key: string,
  rivalWrite: () => Promise<void>,
): WebWriter {
  let fired = false
  const fireAfterReading = async (readKey: string) => {
    if (readKey !== key || fired) return
    fired = true
    await rivalWrite()
  }
  return {
    ...writer,
    async getJson(readKey) {
      const body = await writer.getJson(readKey)
      await fireAfterReading(readKey)
      return body
    },
    async getJsonWithEtag(readKey) {
      const read = await writer.getJsonWithEtag(readKey)
      await fireAfterReading(readKey)
      return read
    },
  }
}
