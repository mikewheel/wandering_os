import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { mockClient } from 'aws-sdk-client-mock'
import {
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { createS3AssetStore } from '../src/assets.js'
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

describe.skipIf(!exiftool)('a published video and its poster carry no metadata (PRD §9.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wos-poster-exif-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('a video with cover art stamped with a place and a camera: the stored copy and both JPEGs carry neither', async () => {
    const cover = join(dir, 'cover.jpg')
    writeFileSync(
      cover,
      await sharp({
        create: { width: 640, height: 480, channels: 3, background: { r: 40, g: 90, b: 160 } },
      })
        .jpeg()
        .toBuffer(),
    )
    execFileSync(exiftool!, [
      '-q',
      '-overwrite_original',
      `-GPSLatitude=${LAT}`,
      '-GPSLatitudeRef=N',
      `-GPSLongitude=${LON}`,
      '-GPSLongitudeRef=E',
      `-Make=${MAKE}`,
      `-Model=${MODEL}`,
      cover,
    ])
    expect(readTags(cover)).toHaveProperty(['GPS:GPSLatitude'])

    const clip = join(dir, 'clip.mp4')
    copyFileSync(join(fixtures, 'clip-cover.mp4'), clip)
    execFileSync(exiftool!, ['-q', '-overwrite_original', `-ItemList:CoverArt<=${cover}`, clip])
    expect(readFileSync(clip).includes(readFileSync(cover))).toBe(true)

    const s3Mock = mockClient(S3Client)
    try {
      // nothing published yet: the 404 a HEAD gets
      s3Mock
        .on(HeadObjectCommand, { Bucket: 'web' })
        .rejects(Object.assign(new Error('Not Found'), { name: 'NotFound' }))
      s3Mock.on(GetObjectTaggingCommand, { Bucket: 'assets' }).resolves({ TagSet: [] })
      s3Mock.on(HeadObjectCommand, { Bucket: 'assets' }).resolves({ ContentLength: 1 })
      s3Mock.on(GetObjectCommand).resolves({
        Body: { transformToByteArray: async () => new Uint8Array(readFileSync(clip)) } as never,
      })
      s3Mock.on(PutObjectCommand).resolves({})
      const store = createS3AssetStore({ s3: new S3Client({}), assetsBucket: 'assets', webBucket: 'web' })

      const files = await store.publishMedia!('trips/t', 'ev', 'raw', 'video')
      expect(files!.poster).toMatchObject({ w: 640, h: 480 }) // the stamped cover, not the clip's own

      const jpegs = s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input)
        .filter((put) => put.ContentType === 'image/jpeg')
      expect(jpegs.map((put) => put.Key)).toEqual(['trips/t/assets/ev.jpg', 'trips/t/assets/ev.thumb.jpg'])
      for (const put of jpegs) {
        const file = join(dir, put.Key!.split('/').at(-1)!)
        writeFileSync(file, put.Body as Buffer)
        const keys = Object.keys(readTags(file))
        expect(keys.filter((key) => /GPS|Make|Model/i.test(key)), put.Key).toEqual([])
      }

      // the copy friends play keeps neither the cover art nor the camera its EXIF names
      const videos = s3Mock
        .commandCalls(PutObjectCommand)
        .map((call) => call.args[0].input)
        .filter((put) => put.ContentType === 'video/mp4')
      expect(videos.map((put) => put.Key)).toEqual(['trips/t/assets/ev.mp4'])
      expect(videos[0]!.Metadata).toMatchObject({ pw: '640', ph: '480' })
      const copy = join(dir, 'ev.mp4')
      const bytes = Buffer.from(videos[0]!.Body as Uint8Array)
      writeFileSync(copy, bytes)
      const keys = Object.keys(readTags(copy))
      expect(keys.filter((key) => !ALLOWED_GROUPS.has(key.split(':')[0]!))).toEqual([])
      expect(keys.filter((key) => /GPS|Make|Model|Cover/i.test(key))).toEqual([])
      expect(bytes.includes(readFileSync(cover))).toBe(false)
      for (const value of [MAKE, MODEL]) {
        expect(bytes.includes(value), `${value} in the stored copy`).toBe(false)
      }
    } finally {
      s3Mock.restore()
    }
  })
})
