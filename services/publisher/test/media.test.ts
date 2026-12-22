import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  AudioSample,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  MP4,
  MovOutputFormat,
  Mp4OutputFormat,
  Output,
  QTFF,
} from 'mediabunny'
import { MediaRejected, boxesOutsideAllowlist, cleanMedia } from '../src/media.js'

/**
 * The cleaner's behavior on small committed files (test/fixtures/README.md).
 * The exiftool proof that no metadata survives is media.exif.test.ts.
 */
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', name)))

const fourcc = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4))

/** Type and codec of every track in an MP4, read back with the library. */
async function tracksOf(bytes: Uint8Array): Promise<{ type: string; codec: string | null }[]> {
  const input = new Input({ source: new BufferSource(bytes), formats: [MP4] })
  return Promise.all(
    (await input.getTracks()).map(async (track) => ({
      type: track.type,
      codec: await track.getCodec(),
    })),
  )
}

/** A copy of a clip without its sound track. */
async function withoutSound(bytes: Uint8Array): Promise<Uint8Array> {
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() })
  const conversion = await Conversion.init({
    input: new Input({ source: new BufferSource(bytes), formats: [MP4, QTFF] }),
    output,
    audio: { discard: true },
    copy: { mode: 'forced' },
    showWarnings: false,
  })
  await conversion.execute()
  return new Uint8Array(output.target.buffer!)
}

/** Creation and modification times in the movie, track and media headers. */
function headerDates(file: Uint8Array): { box: string; created: bigint; modified: bigint }[] {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const dates: { box: string; created: bigint; modified: bigint }[] = []
  const walk = (start: number, end: number): void => {
    for (let at = start; at + 8 <= end; ) {
      const type = fourcc(file, at + 4)
      const size = view.getUint32(at) === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at) || end - at
      if (type === 'moov' || type === 'trak' || type === 'mdia') walk(at + 8, at + size)
      if (type === 'mvhd' || type === 'tkhd' || type === 'mdhd') {
        const long = file[at + 8] === 1 // version 1 holds 64-bit times
        dates.push({
          box: type,
          created: long ? view.getBigUint64(at + 12) : BigInt(view.getUint32(at + 12)),
          modified: long ? view.getBigUint64(at + 20) : BigInt(view.getUint32(at + 16)),
        })
      }
      at += size
    }
  }
  walk(0, file.byteLength)
  return dates
}

/** A copy of a voice note whose sound track carries a name, as some recorders write. */
async function withTrackName(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const track = (await new Input({ source: new BufferSource(bytes), formats: [MP4] }).getPrimaryAudioTrack())!
  const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() })
  const source = new EncodedAudioPacketSource('aac')
  output.addAudioTrack(source, { name })
  await output.start()
  const decoderConfig = (await track.getDecoderConfig())!
  let first = true
  for await (const packet of new EncodedPacketSink(track).packets()) {
    await source.add(packet, first ? { decoderConfig } : undefined)
    first = false
  }
  source.close()
  await output.finalize()
  return new Uint8Array(output.target.buffer!)
}

/** One second of a voice note recorded as uncompressed PCM in a QuickTime file. */
async function pcmVoiceNote(): Promise<Uint8Array> {
  const output = new Output({ format: new MovOutputFormat(), target: new BufferTarget() })
  const source = new AudioSampleSource({ codec: 'pcm-s16' })
  output.addAudioTrack(source)
  await output.start()
  const sampleRate = 44_100
  await source.add(
    new AudioSample({ data: new Int16Array(sampleRate), format: 's16', numberOfChannels: 1, sampleRate, timestamp: 0 }),
  )
  source.close()
  await output.finalize()
  return new Uint8Array(output.target.buffer!)
}

describe('cleanMedia copies sound and picture into a new MP4', () => {
  it('a voice note comes out as AAC in an MP4 holding only allowlisted boxes', async () => {
    const clean = await cleanMedia(fixture('tone.m4a'), 'audio')
    expect(clean.kind).toBe('audio')
    expect(clean.durationSec).toBeCloseTo(3.0, 1)
    expect(fourcc(clean.bytes, 4)).toBe('ftyp')
    expect(boxesOutsideAllowlist(clean.bytes)).toEqual([])
    expect(await tracksOf(clean.bytes)).toEqual([{ type: 'audio', codec: 'aac' }])
    expect(clean).not.toHaveProperty('w')
    expect(clean.poster).toBeNull()
  })

  it('gives the same bytes on every run', async () => {
    const first = await cleanMedia(fixture('clip-h264.mov'), 'video')
    const second = await cleanMedia(fixture('clip-h264.mov'), 'video')
    expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true)
  })

  it('writes header dates of zero, so a file shows neither its capture time nor its publish time', async () => {
    for (const [name, kind, boxes] of [
      ['tone.m4a', 'audio', ['mvhd', 'tkhd', 'mdhd']],
      ['clip-h264.mov', 'video', ['mvhd', 'tkhd', 'mdhd', 'tkhd', 'mdhd']],
    ] as const) {
      const original = fixture(name)
      expect(headerDates(original).some(({ created }) => created > 0n), `${name} is dated`).toBe(true)
      const dates = headerDates((await cleanMedia(original, kind)).bytes)
      expect(dates.map(({ box }) => box)).toEqual(boxes)
      for (const date of dates) expect(date, `${name} ${date.box}`).toMatchObject({ created: 0n, modified: 0n })
    }
  })

  it('a video keeps its picture, its sound and its display size', async () => {
    const clean = await cleanMedia(fixture('clip-h264.mov'), 'video')
    expect(clean.kind).toBe('video')
    expect([clean.w, clean.h]).toEqual([320, 240])
    expect(clean.durationSec).toBeCloseTo(3.0, 1)
    expect(boxesOutsideAllowlist(clean.bytes)).toEqual([])
    expect(await tracksOf(clean.bytes)).toEqual([
      { type: 'video', codec: 'avc' },
      { type: 'audio', codec: 'aac' },
    ])
  })

  it('a portrait video reports its size after rotation', async () => {
    const clean = await cleanMedia(fixture('clip-portrait.mov'), 'video')
    expect([clean.w, clean.h]).toEqual([240, 320])
  })

  it('a video without sound is still a video', async () => {
    const clean = await cleanMedia(await withoutSound(fixture('clip-h264.mov')), 'video')
    expect(await tracksOf(clean.bytes)).toEqual([{ type: 'video', codec: 'avc' }])
  })

  it('a video asked for as audio gives its sound alone', async () => {
    const clean = await cleanMedia(fixture('clip-h264.mov'), 'audio')
    expect(await tracksOf(clean.bytes)).toEqual([{ type: 'audio', codec: 'aac' }])
    expect(clean).not.toHaveProperty('w')
  })

  it('returns cover art as the poster, as uploaded, and leaves it out of the copy', async () => {
    const original = fixture('clip-cover.mp4')
    const clean = await cleanMedia(original, 'video')
    const poster = Buffer.from(clean.poster!)
    expect(poster.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8])) // a JPEG
    expect(Buffer.from(original).includes(poster)).toBe(true)
    expect(Buffer.from(clean.bytes).includes(poster.subarray(0, 256))).toBe(false)
    expect(boxesOutsideAllowlist(clean.bytes)).toEqual([])
  })

  it('reads no cover art for a file published as audio', async () => {
    expect((await cleanMedia(fixture('clip-cover.mp4'), 'audio')).poster).toBeNull()
  })
})

describe('cleanMedia refuses what it cannot publish', () => {
  it('an HEVC video, which some browsers play as sound without a picture', async () => {
    const refusal = cleanMedia(fixture('clip-hevc.mov'), 'video')
    await expect(refusal).rejects.toBeInstanceOf(MediaRejected)
    await expect(refusal).rejects.toThrow('cannot copy the video track (hvc1, cannot_copy)')
  })

  it('a voice note in a codec other than AAC, which not every browser plays', async () => {
    const refusal = cleanMedia(await pcmVoiceNote(), 'audio')
    await expect(refusal).rejects.toBeInstanceOf(MediaRejected)
    await expect(refusal).rejects.toThrow('cannot copy the audio track (sowt, cannot_copy)')
  })

  it('a track with a name, which the library would copy into the new file', async () => {
    const named = await withTrackName(fixture('tone.m4a'), 'Field recorder 7')
    expect(await (await new Input({ source: new BufferSource(named), formats: [MP4] }).getPrimaryAudioTrack())!.getName()).toBe(
      'Field recorder 7',
    )
    const refusal = cleanMedia(named, 'audio')
    await expect(refusal).rejects.toBeInstanceOf(MediaRejected)
    await expect(refusal).rejects.toThrow('the audio track carries a name')
  })

  it('an audio file asked for as video, and a silent video asked for as audio', async () => {
    await expect(cleanMedia(fixture('tone.m4a'), 'video')).rejects.toThrow(
      new MediaRejected('no video track'),
    )
    const silent = await withoutSound(fixture('clip-h264.mov'))
    await expect(cleanMedia(silent, 'audio')).rejects.toThrow(new MediaRejected('no audio track'))
  })

  it('a JPEG, an empty file and a file cut before its index', async () => {
    const movie = fixture('clip-h264.mov') // its moov box comes last
    for (const unreadable of [
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]),
      new Uint8Array(0),
      movie.subarray(0, movie.length / 2),
    ]) {
      const refusal = cleanMedia(unreadable, 'video')
      await expect(refusal).rejects.toBeInstanceOf(MediaRejected)
      await expect(refusal).rejects.toThrow(/^unreadable file: /)
    }
  })

  it('a file cut before its first sample', async () => {
    const tone = fixture('tone.m4a')
    const mediaData = Buffer.from(tone).indexOf('mdat') + 4
    await expect(cleanMedia(tone.subarray(0, mediaData), 'audio')).rejects.toThrow(
      new MediaRejected('no samples to copy'),
    )
  })

  it('a copy that writes metadata boxes, as a library change could', async () => {
    const init = Conversion.init
    const keepTags = vi
      .spyOn(Conversion, 'init')
      .mockImplementation((options) => init.call(Conversion, { ...options, tags: (tags) => tags }))
    try {
      const refusal = cleanMedia(fixture('clip-h264.mov'), 'video')
      await expect(refusal).rejects.toThrow(/^cleaned file holds boxes outside the allowlist: .*\/moov\/udta/)
      await expect(refusal).rejects.not.toBeInstanceOf(MediaRejected)
    } finally {
      keepTags.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// boxesOutsideAllowlist — the check every cleaned file passes
// ---------------------------------------------------------------------------

const box = (type: string, ...children: Uint8Array[]): Uint8Array => {
  const body = Buffer.concat(children)
  const out = Buffer.alloc(8 + body.length)
  out.writeUInt32BE(out.length, 0)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  return out
}
const bytes = (...parts: (Uint8Array | number[])[]): Uint8Array =>
  Buffer.concat(parts.map((part) => Buffer.from(part)))

describe('boxesOutsideAllowlist', () => {
  it('lists the metadata boxes of an iPhone-style movie', () => {
    expect(boxesOutsideAllowlist(fixture('clip-h264.mov'))).toEqual(
      expect.arrayContaining(['/wide', '/moov/udta', '/moov/meta']),
    )
  })

  it('walks the container boxes and passes the boxes of a copied track', () => {
    const track = box('trak', box('tkhd'), box('mdia', box('mdhd'), box('hdlr'), box('minf', box('stbl', box('stsd')))))
    expect(boxesOutsideAllowlist(bytes(box('ftyp'), box('moov', box('mvhd'), track), box('mdat')))).toEqual([])
    expect(boxesOutsideAllowlist(bytes(box('moov', box('trak', box('uuid')))))).toEqual(['/moov/trak/uuid'])
  })

  it('reads 64-bit sizes and a last box that runs to the end of the file', () => {
    const large = bytes([0, 0, 0, 1], Buffer.from('mdat'), [0, 0, 0, 0, 0, 0, 0, 20], [1, 2, 3, 4])
    const toTheEnd = bytes([0, 0, 0, 0], Buffer.from('mdat'), [1, 2, 3])
    expect(boxesOutsideAllowlist(bytes(box('ftyp'), large, box('udta')))).toEqual(['/udta'])
    expect(boxesOutsideAllowlist(bytes(box('ftyp'), toTheEnd))).toEqual([])
  })

  it('reports sizes that do not fit and fragments too short for a header', () => {
    expect(boxesOutsideAllowlist(bytes(box('ftyp'), [0, 0, 0, 99], Buffer.from('moov')))).toEqual(['/moov<bad size>'])
    expect(boxesOutsideAllowlist(bytes([0, 0, 0, 4], Buffer.from('mdat')))).toEqual(['/mdat<bad size>'])
    expect(boxesOutsideAllowlist(bytes(box('ftyp'), [0, 0, 0]))).toEqual(['/<truncated>'])
    expect(boxesOutsideAllowlist(bytes([0, 0, 0, 1], Buffer.from('mdat'), [0, 0]))).toEqual(['/mdat<truncated>'])
    expect(boxesOutsideAllowlist(bytes(box('moov', box('mvhd'), Buffer.from([1, 2]))))).toEqual(['/moov/<truncated>'])
  })
})
