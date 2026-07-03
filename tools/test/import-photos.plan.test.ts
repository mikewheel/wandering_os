import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { envelopeSchema, uuidFromSha256 } from '@wos/shared'
import {
  parseArgs,
  parseExifDate,
  parseUtcOffset,
  planImport,
  type ParsedPhoto,
} from '../src/import-photos.js'

/** Deterministic fake photo — ids derived from the file name like real bytes would be. */
const photo = (file: string, over: Partial<ParsedPhoto> = {}): ParsedPhoto => {
  const bytes = Buffer.from(`bytes-of-${file}`)
  return {
    file: `/photos/${file}`,
    eventId: uuidFromSha256(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    createdAt: '2023-09-14T08:00:00.000Z',
    tzOffsetMin: null,
    caption: null,
    ...over,
  }
}

const IMPORTED_AT = '2026-07-02T12:00:00.000Z'
const NAME = 'Iceland · Sep 2023'

describe('parseExifDate (PRD §10.1 — EXIF time is authoritative, never mtime)', () => {
  it('anchors to UTC when OffsetTimeOriginal is present', () => {
    expect(parseExifDate('2023:09:14 10:23:45', '+02:00')).toEqual({
      createdAt: '2023-09-14T08:23:45.000Z',
      tzOffsetMin: 120,
    })
    expect(parseExifDate('2023:09:14 10:23:45', '-07:00')).toEqual({
      createdAt: '2023-09-14T17:23:45.000Z',
      tzOffsetMin: -420,
    })
  })

  it('records naive local time with tzOffsetMin null when the offset is absent', () => {
    expect(parseExifDate('2023:09:14 10:23:45')).toEqual({
      createdAt: '2023-09-14T10:23:45.000Z',
      tzOffsetMin: null,
    })
  })

  it('rejects garbage', () => {
    expect(parseExifDate(undefined)).toBeNull()
    expect(parseExifDate('not a date')).toBeNull()
    expect(parseExifDate('2023-09-14 10:23:45')).toBeNull() // EXIF uses colons
  })

  it('parses UTC offsets', () => {
    expect(parseUtcOffset('Z')).toBe(0)
    expect(parseUtcOffset('+00:00')).toBe(0)
    expect(parseUtcOffset('+0530')).toBe(330)
    expect(parseUtcOffset('junk')).toBeNull()
    expect(parseUtcOffset(undefined)).toBeNull()
  })
})

describe('planImport (pure — PRD §10.1)', () => {
  const iceland = [
    photo('c-last.jpg', {
      createdAt: '2023-09-16T19:05:00.000Z',
      tzOffsetMin: 0,
      lat: 63.4427,
      lon: -19.0068,
      alt: 8.2,
    }),
    photo('a-first.jpg', {
      createdAt: '2023-09-14T08:23:45.000Z',
      tzOffsetMin: 0,
      lat: 64.1265,
      lon: -21.8174,
      caption: 'Harbor cats',
      width: 4032,
      height: 3024,
    }),
    photo('b-middle.jpg', { createdAt: '2023-09-15T12:00:00.000Z' }), // no GPS
  ]

  it('orders photos ascending by capture time', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    expect(plan.photos.map((p) => p.file)).toEqual([
      '/photos/a-first.jpg',
      '/photos/b-middle.jpg',
      '/photos/c-last.jpg',
    ])
  })

  it('synthesizes trip_start/trip_end from the first/last timestamps', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    expect(plan.tripStart.type).toBe('trip_start')
    expect(plan.tripStart.createdAt).toBe('2023-09-14T08:23:45.000Z')
    expect(plan.tripStart.text).toBe(NAME)
    expect(plan.tripStart.tripId).toBe(plan.tripId)
    expect(plan.tripEnd.type).toBe('trip_end')
    expect(plan.tripEnd.createdAt).toBe('2023-09-16T19:05:00.000Z')
    expect(plan.tripEnd.tripId).toBe(plan.tripId)
    for (const env of plan.photos.map((p) => p.envelope)) {
      expect(env.tripId).toBe(plan.tripId)
    }
  })

  it('is byte-identical across two runs, regardless of input order (idempotent re-run)', () => {
    const runA = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    const shuffled = [iceland[1]!, iceland[2]!, iceland[0]!].map((p) => ({ ...p }))
    const runB = planImport(shuffled, { name: NAME, importedAt: IMPORTED_AT })
    expect(JSON.stringify(runB)).toBe(JSON.stringify(runA))
    expect(runB.tripId).toBe(runA.tripId)
    expect(runB.photos.map((p) => p.envelope.eventId)).toEqual(
      runA.photos.map((p) => p.envelope.eventId),
    )
  })

  it('keeps photo eventId = uuidFrom(sha256(fileBytes))', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    expect(plan.photos[0]!.envelope.eventId).toBe(uuidFromSha256(Buffer.from('bytes-of-a-first.jpg')))
  })

  it('includes no-GPS photos WITHOUT coords (they graph as non-Geo :Photo:Imported)', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    const noGps = plan.photos.find((p) => p.file.endsWith('b-middle.jpg'))!.envelope
    expect(noGps.meta.lat).toBeUndefined()
    expect(noGps.meta.lon).toBeUndefined()
    expect(plan.geotaggedCount).toBe(2)
    const withGps = plan.photos.find((p) => p.file.endsWith('c-last.jpg'))!.envelope
    expect(withGps.meta).toMatchObject({ lat: 63.4427, lon: -19.0068, alt: 8.2 })
  })

  it('carries the EXIF caption and dimensions', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    const first = plan.photos[0]!.envelope
    expect(first.text).toBe('Harbor cats')
    expect(first.meta).toMatchObject({ width: 4032, height: 3024 })
  })

  it('skips files without a usable timestamp, with a warning (mtime is not a fallback)', () => {
    const plan = planImport([...iceland, photo('no-exif.png', { createdAt: null })], {
      name: NAME,
      importedAt: IMPORTED_AT,
    })
    expect(plan.photos).toHaveLength(3)
    expect(plan.warnings).toHaveLength(1)
    expect(plan.warnings[0]).toMatch(/no-exif\.png/)
    expect(plan.warnings[0]).toMatch(/mtime/)
  })

  it('throws when no photo has a usable timestamp', () => {
    expect(() =>
      planImport([photo('x.jpg', { createdAt: null })], { name: NAME }),
    ).toThrow(/no photos with a usable EXIF timestamp/)
  })

  it('emits only valid canonical envelopes with meta.importedAt (PRD §3.2)', () => {
    const plan = planImport(iceland, { name: NAME, importedAt: IMPORTED_AT })
    const all = [plan.tripStart, ...plan.photos.map((p) => p.envelope), plan.tripEnd]
    for (const env of all) {
      const result = envelopeSchema.safeParse(env)
      expect(result.success, JSON.stringify(result.error?.issues)).toBe(true)
      expect(env.meta.importedAt).toBe(IMPORTED_AT)
    }
  })
})

describe('parseArgs', () => {
  it('parses the full flag set', () => {
    expect(
      parseArgs([
        '/photos/iceland',
        '--name',
        NAME,
        '--endpoint',
        'https://api.example.com/v1/produce',
        '--token',
        'tok',
        '--dry-run',
        '--concurrency',
        '5',
      ]),
    ).toEqual({
      folder: '/photos/iceland',
      name: NAME,
      endpoint: 'https://api.example.com/v1/produce',
      token: 'tok',
      dryRun: true,
      concurrency: 5,
    })
  })

  it('defaults concurrency to 3 and dry-run to false', () => {
    expect(parseArgs(['/p', '--name', 'x'])).toMatchObject({ concurrency: 3, dryRun: false })
  })

  it('rejects missing folder, missing name, bad concurrency, unknown flags', () => {
    expect(() => parseArgs(['--name', 'x'])).toThrow(/usage/)
    expect(() => parseArgs(['/p'])).toThrow(/--name is required/)
    expect(() => parseArgs(['/p', '--name', 'x', '--concurrency', 'zero'])).toThrow(/positive integer/)
    expect(() => parseArgs(['/p', '--name', 'x', '--nope'])).toThrow(/unknown argument/)
  })
})
