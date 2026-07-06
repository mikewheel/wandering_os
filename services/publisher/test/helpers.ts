import { newSeq, type Envelope } from '@wos/shared'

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

export interface MemoryWebWriter {
  putJson(key: string, body: unknown, cacheControl: string): Promise<void>
  getJson(key: string): Promise<unknown>
  deletePrefix(prefix: string): Promise<number>
  /** every write in order — duplicates visible */
  puts: { key: string; body: unknown; cacheControl: string }[]
  /** every deletePrefix call in order */
  deletes: string[]
  /** last write per key */
  files: Map<string, unknown>
}

export function memoryWebWriter(): MemoryWebWriter {
  const puts: MemoryWebWriter['puts'] = []
  const deletes: string[] = []
  const files = new Map<string, unknown>()
  return {
    puts,
    deletes,
    files,
    async putJson(key, body, cacheControl) {
      puts.push({ key, body: structuredClone(body), cacheControl })
      files.set(key, structuredClone(body))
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
  }
}
