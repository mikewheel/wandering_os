import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { renderAssetVariants } from '../src/assets.js'

/**
 * PRD §15 scrub row: "published asset has zero GPS EXIF (shell out to exiftool
 * and assert)". The original is a sharp-generated JPEG that we stamp with GPS
 * + device EXIF via exiftool first, so the assertion proves the strip, not an
 * accidentally-clean input.
 *
 * exiftool is required locally (`brew install exiftool` — found at
 * /opt/homebrew/bin/exiftool) and in CI (`apt-get install -y
 * libimage-exiftool-perl`); the suite skips with this note when missing.
 */
const exiftool = (() => {
  try {
    return execFileSync('which', ['exiftool']).toString().trim() || undefined
  } catch {
    return undefined
  }
})()

const readTags = (file: string): Record<string, unknown> =>
  (JSON.parse(execFileSync(exiftool!, ['-j', file]).toString()) as Record<string, unknown>[])[0]!

describe.skipIf(!exiftool)('published assets carry zero EXIF (PRD §9.2)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wos-exif-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('re-encode strips GPS and device tags from a GPS-stamped original', async () => {
    const original = join(dir, 'original.jpg')
    writeFileSync(
      original,
      await sharp({
        create: { width: 2400, height: 1600, channels: 3, background: { r: 120, g: 140, b: 80 } },
      })
        .jpeg()
        .toBuffer(),
    )
    execFileSync(exiftool!, [
      '-overwrite_original',
      '-GPSLatitude=37.7749',
      '-GPSLatitudeRef=N',
      '-GPSLongitude=122.4194',
      '-GPSLongitudeRef=W',
      '-GPSAltitude=15',
      '-Make=Apple',
      '-Model=iPhone 12 Pro',
      original,
    ])
    const stamped = readTags(original)
    // the fixture really carries what an iPhone JPEG carries
    expect(stamped.GPSLatitude).toBeDefined()
    expect(stamped.GPSLongitude).toBeDefined()
    expect(stamped.Make).toBe('Apple')

    const variants = await renderAssetVariants(readFileSync(original))
    for (const [name, buffer] of [
      ['web', variants.web],
      ['thumb', variants.thumb],
    ] as const) {
      const out = join(dir, `${name}.jpg`)
      writeFileSync(out, buffer)
      const tags = readTags(out)
      const gpsTags = Object.keys(tags).filter((key) => key.startsWith('GPS'))
      expect(gpsTags, `${name} must carry zero GPS EXIF`).toEqual([])
      expect(tags.Make, `${name} must not leak device make`).toBeUndefined()
      expect(tags.Model, `${name} must not leak device model`).toBeUndefined()
      expect(tags.SerialNumber).toBeUndefined()
    }
  })

  it('long edge 1600 for web, 320 for thumb; small originals never enlarged', async () => {
    const landscape = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()
    const v = await renderAssetVariants(landscape)
    expect([v.w, v.h]).toEqual([1600, 1067]) // matches the fixture 1600/1067 shape
    const thumbMeta = await sharp(v.thumb).metadata()
    expect([thumbMeta.width, thumbMeta.height]).toEqual([320, 213])

    const portrait = await sharp({
      create: { width: 1600, height: 2400, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()
    const p = await renderAssetVariants(portrait)
    expect([p.w, p.h]).toEqual([1067, 1600])

    const small = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer()
    const s = await renderAssetVariants(small)
    expect([s.w, s.h]).toEqual([800, 600])
  })

  it('honors EXIF orientation before stripping it', async () => {
    // landscape pixels + Orientation=6 (rotate 90 CW) === portrait photo
    const rotated = await sharp({
      create: { width: 2400, height: 1600, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer()
    const v = await renderAssetVariants(rotated)
    expect(v.h).toBeGreaterThan(v.w) // pixels rotated, tag gone
    const meta = await sharp(v.web).metadata()
    expect(meta.orientation).toBeUndefined()
  })
})
