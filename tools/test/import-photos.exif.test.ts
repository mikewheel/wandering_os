import { execFile, execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { planImport, scanFolder, type ParsedPhoto } from '../src/import-photos.js'

const EXIFTOOL = (() => {
  try {
    return execFileSync('which', ['exiftool']).toString().trim() || undefined
  } catch {
    return undefined
  }
})()
const run = promisify(execFile)

/**
 * Real-EXIF fixtures generated in-test: sharp draws the JPEG, exiftool stamps
 * DateTimeOriginal/offset/GPS/caption — the same tags Photos.app exports carry.
 * Skipped when exiftool is not on PATH (brew install exiftool / apt-get
 * install libimage-exiftool-perl).
 */
describe.skipIf(!EXIFTOOL)('scanFolder + planImport against real EXIF', () => {
  let dir: string
  let scanned: ParsedPhoto[]

  const jpeg = (width: number, height: number, background: string) =>
    sharp({ create: { width, height, channels: 3, background } }).jpeg().toBuffer()

  const stamp = (file: string, tags: string[]) =>
    run(EXIFTOOL!, ['-overwrite_original', ...tags, file])

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wos-import-'))
    await sharp(await jpeg(320, 200, '#993322')).toFile(join(dir, 'a-reykjavik.jpg'))
    await sharp(await jpeg(200, 320, '#229933')).toFile(join(dir, 'b-noon.jpeg'))
    await sharp(await jpeg(160, 120, '#223399')).toFile(join(dir, 'c-vik.jpg'))
    await sharp(await jpeg(64, 64, '#999999')).png().toFile(join(dir, 'd-no-exif.png'))
    await writeFile(join(dir, 'not-an-image.txt'), 'decoy — must be ignored by the scanner')

    await stamp(join(dir, 'a-reykjavik.jpg'), [
      '-DateTimeOriginal=2023:09:14 10:23:45',
      '-OffsetTimeOriginal=+02:00',
      '-GPSLatitude=64.1265',
      '-GPSLatitudeRef=N',
      '-GPSLongitude=21.8174',
      '-GPSLongitudeRef=W',
      '-ImageDescription=Harbor cats',
    ])
    // no OffsetTimeOriginal, no GPS — naive local time, non-Geo photo
    await stamp(join(dir, 'b-noon.jpeg'), ['-DateTimeOriginal=2023:09:15 12:00:00'])
    await stamp(join(dir, 'c-vik.jpg'), [
      '-DateTimeOriginal=2023:09:16 19:05:00',
      '-OffsetTimeOriginal=+00:00',
      '-GPSLatitude=63.4427',
      '-GPSLatitudeRef=N',
      '-GPSLongitude=19.0068',
      '-GPSLongitudeRef=W',
      '-GPSAltitude=12.5',
      '-GPSAltitudeRef=0',
    ])
    scanned = await scanFolder(dir)
  }, 30_000)

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
  })

  const byName = (name: string) => scanned.find((p) => basename(p.file) === name)!

  it('scans only image files', () => {
    expect(scanned.map((p) => basename(p.file)).sort()).toEqual([
      'a-reykjavik.jpg',
      'b-noon.jpeg',
      'c-vik.jpg',
      'd-no-exif.png',
    ])
  })

  it('anchors DateTimeOriginal to UTC via OffsetTimeOriginal', () => {
    const a = byName('a-reykjavik.jpg')
    expect(a.createdAt).toBe('2023-09-14T08:23:45.000Z')
    expect(a.tzOffsetMin).toBe(120)
    const c = byName('c-vik.jpg')
    expect(c.createdAt).toBe('2023-09-16T19:05:00.000Z')
    expect(c.tzOffsetMin).toBe(0)
  })

  it('keeps tzOffsetMin null (never the host zone) when the offset tag is absent', () => {
    const b = byName('b-noon.jpeg')
    expect(b.createdAt).toBe('2023-09-15T12:00:00.000Z')
    expect(b.tzOffsetMin).toBeNull()
  })

  it('extracts GPS (west longitude negative), altitude, caption, and dimensions', () => {
    const a = byName('a-reykjavik.jpg')
    expect(a.lat).toBeCloseTo(64.1265, 4)
    expect(a.lon).toBeCloseTo(-21.8174, 4)
    expect(a.caption).toBe('Harbor cats')
    expect(a.width).toBe(320)
    expect(a.height).toBe(200)
    const c = byName('c-vik.jpg')
    expect(c.alt).toBeCloseTo(12.5, 1)
    const b = byName('b-noon.jpeg')
    expect(b.lat).toBeUndefined()
    expect(b.lon).toBeUndefined()
  })

  it('leaves createdAt null for files without DateTimeOriginal', () => {
    expect(byName('d-no-exif.png').createdAt).toBeNull()
  })

  it('plans the folder end-to-end: 3 photos, 1 skip warning, stable ids across rescans', async () => {
    const importedAt = '2026-07-02T12:00:00.000Z'
    const plan = planImport(scanned, { name: 'Iceland · Sep 2023', importedAt })
    expect(plan.photos.map((p) => basename(p.file))).toEqual([
      'a-reykjavik.jpg',
      'b-noon.jpeg',
      'c-vik.jpg',
    ])
    expect(plan.warnings).toHaveLength(1)
    expect(plan.warnings[0]).toMatch(/d-no-exif\.png/)
    expect(plan.geotaggedCount).toBe(2)

    // Re-scan the same folder → byte-identical plan (the §10.4 zero-duplicates re-run).
    const again = planImport(await scanFolder(dir), { name: 'Iceland · Sep 2023', importedAt })
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan))
  }, 30_000)
})
