import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { cleanMedia, type MediaKind } from '../src/media.js'

/**
 * PRD §15 scrub row, for voice notes and videos: a published file carries no
 * place, device or capture-date metadata. Each fixture is stamped with the
 * place, make, model, software and a serial number in every QuickTime
 * metadata format and in XMP, then cleaned. The stamps are checked first, so
 * the assertions prove the removal rather than an input that was already
 * clean. The clips also carry a timed location track, one sample a second,
 * as iPhone cameras record.
 *
 * exiftool is required locally (`brew install exiftool`) and in CI
 * (`apt-get install -y libimage-exiftool-perl`); the suite skips without it.
 */
const exiftool = (() => {
  try {
    return execFileSync('which', ['exiftool']).toString().trim() || undefined
  } catch {
    return undefined
  }
})()

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

const LAT = '35.6586'
const LON = '139.7454'
const MAKE = 'Apple'
const MODEL = 'iPhone 12 Pro'
const SOFTWARE = '26.5'
const SERIAL = 'F17XYZ123'
/** the place in the clips' timed location track (fixtures/make-clip.swift) */
const TRACK_PLACE = '+42.3601'

const stamp = (file: string): void => {
  execFileSync(exiftool!, [
    '-q',
    '-overwrite_original',
    `-Keys:GPSCoordinates=${LAT}, ${LON}, 12`,
    `-UserData:GPSCoordinates=${LAT}, ${LON}, 12`,
    `-ItemList:GPSCoordinates=${LAT}, ${LON}`,
    `-Keys:Make=${MAKE}`,
    `-Keys:Model=${MODEL}`,
    `-Keys:Software=${SOFTWARE}`,
    `-UserData:Make=${MAKE}`,
    `-UserData:Model=${MODEL}`,
    `-XMP:GPSLatitude=${LAT}`,
    `-XMP:GPSLongitude=${LON}`,
    `-XMP:SerialNumber=${SERIAL}`,
    file,
  ])
}

/** Every tag exiftool can read, timed metadata included, as raw values. */
const readTags = (file: string): Record<string, unknown> =>
  (
    JSON.parse(
      execFileSync(exiftool!, ['-j', '-G1', '-a', '-ee', '-n', file]).toString(),
    ) as Record<string, unknown>[]
  )[0]!

/** File facts, the movie header and the headers of the two tracks a page plays. */
const ALLOWED_GROUPS = new Set([
  'SourceFile',
  'ExifTool',
  'System',
  'File',
  'QuickTime',
  'Track1',
  'Track2',
  'Composite',
])

const STAMPED_TAGS = [
  'Keys:GPSCoordinates',
  'UserData:GPSCoordinates',
  'ItemList:GPSCoordinates',
  'Keys:Make',
  'Keys:Model',
  'Keys:Software',
  'UserData:Make',
  'UserData:Model',
  'XMP-exif:GPSLatitude',
  'XMP-exif:GPSLongitude',
  'XMP-exifEX:SerialNumber',
]

describe.skipIf(!exiftool)('published voice notes and videos carry no metadata (PRD §9.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wos-media-exif-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  const cases: { name: string; kind: MediaKind; timedTrack: boolean }[] = [
    { name: 'tone.m4a', kind: 'audio', timedTrack: false },
    { name: 'clip-h264.mov', kind: 'video', timedTrack: true },
    { name: 'clip-portrait.mov', kind: 'video', timedTrack: true },
    { name: 'clip-cover.mp4', kind: 'video', timedTrack: false },
    // the sound of a clip whose picture cannot be published
    { name: 'clip-hevc.mov', kind: 'audio', timedTrack: true },
  ]

  for (const { name, kind, timedTrack } of cases) {
    it(`${name} as ${kind}: no place, device or date survives`, async () => {
      const original = join(dir, name)
      copyFileSync(join(fixtures, name), original)
      stamp(original)

      const stamped = readTags(original)
      for (const tag of STAMPED_TAGS) expect(stamped, `stamped ${tag}`).toHaveProperty([tag])
      if (timedTrack) {
        expect(stamped, 'the timed location track').toHaveProperty(['Track3:GPSCoordinates'])
        expect(readFileSync(original).includes(TRACK_PLACE)).toBe(true)
      }

      const clean = await cleanMedia(readFileSync(original), kind)
      const cleaned = join(dir, `${name}.clean.${kind === 'audio' ? 'm4a' : 'mp4'}`)
      writeFileSync(cleaned, clean.bytes)
      const tags = readTags(cleaned)

      const keys = Object.keys(tags)
      expect(keys.filter((key) => !ALLOWED_GROUPS.has(key.split(':')[0]!))).toEqual([])
      expect(keys.filter((key) => /GPS|Make|Model|Software|Serial/i.test(key))).toEqual([])
      const dates = Object.entries(tags).filter(([key]) => /^(QuickTime|Track\d):\w*Date$/.test(key))
      expect(dates.length).toBeGreaterThan(0)
      for (const [key, value] of dates) expect(value, key).toBe('0000:00:00 00:00:00')

      const bytes = Buffer.from(clean.bytes)
      for (const value of [LAT, LON, MAKE, MODEL, 'iPhone', SOFTWARE, SERIAL, TRACK_PLACE]) {
        expect(bytes.includes(value), `${value} in the cleaned bytes`).toBe(false)
      }
    })
  }
})
