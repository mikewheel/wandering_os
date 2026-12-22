import {
  BufferSource,
  BufferTarget,
  Conversion,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  type InputVideoTrack,
} from 'mediabunny'

/**
 * Voice notes and videos (PRD §9.2): the cleaner copies the encoded sound and
 * picture of an upload into a new MP4 written by `mediabunny`, which carries
 * nothing else: no tags, no timed metadata tracks and header dates of zero.
 * The library is pinned to one exact version because it sits on the privacy
 * boundary, and every file it writes must pass `boxesOutsideAllowlist`
 * before it is returned, so a change in what the library writes stops media
 * from publishing. media.exif.test.ts proves the result with exiftool.
 *
 * Only AVC video and AAC sound are copied, the formats every browser plays.
 * The encoded streams pass through unchanged and are not inspected.
 */

/**
 * Stored on every published media file; a publish cleans a file again when
 * the stored version differs. After a change here, raise it, publish every
 * trip and the atlas, and invalidate `/trips/*` and `/atlas/assets/*` in
 * CloudFront, which caches each file for a year (publisher README).
 */
export const MEDIA_PIPELINE_VERSION = '1'

/** Larger uploads publish without their file, because the copy is made in memory. */
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024

export type MediaKind = 'audio' | 'video'

/** Boxes that hold other boxes; the check walks into them. */
const CONTAINERS = new Set(['moov', 'trak', 'edts', 'mdia', 'minf', 'dinf', 'stbl'])

/** Every other box the cleaner writes: the file type, headers, sample tables and the media data. */
const LEAVES = new Set([
  'ftyp', 'mdat', 'mvhd', 'tkhd', 'elst', 'mdhd', 'hdlr', 'vmhd', 'smhd', 'dref',
  'stsd', 'stts', 'ctts', 'cslg', 'stsc', 'stsz', 'stco', 'co64', 'stss', 'sgpd', 'sbgp',
])

/**
 * Paths of the boxes in an MP4 that are not on the allowlist, such as
 * `/moov/udta`, plus any box whose size does not fit (`<bad size>`) and any
 * trailing fragment too short for a header (`<truncated>`). Empty means clean.
 */
export function boxesOutsideAllowlist(bytes: Uint8Array): string[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const outside: string[] = []
  const walk = (start: number, end: number, path: string): void => {
    let at = start
    while (at < end) {
      if (end - at < 8) {
        outside.push(`${path}/<truncated>`)
        return
      }
      let size = view.getUint32(at)
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8))
      let header = 8
      if (size === 1) {
        if (end - at < 16) {
          outside.push(`${path}/${type}<truncated>`)
          return
        }
        size = Number(view.getBigUint64(at + 8))
        header = 16
      } else if (size === 0) {
        size = end - at
      }
      if (size < header || at + size > end) {
        outside.push(`${path}/${type}<bad size>`)
        return
      }
      if (CONTAINERS.has(type)) walk(at + header, at + size, `${path}/${type}`)
      else if (!LEAVES.has(type)) outside.push(`${path}/${type}`)
      at += size
    }
  }
  walk(0, bytes.byteLength, '')
  return outside
}

/** An upload the cleaner cannot publish: unreadable, the wrong codec, a named track, or nothing to play. */
export class MediaRejected extends Error {
  override name = 'MediaRejected'
}

export interface CleanMedia {
  kind: MediaKind
  /** the new MP4 */
  bytes: Uint8Array
  durationSec: number
  /** a video's display size, after rotation */
  w?: number
  h?: number
  /**
   * A video's embedded cover art, as uploaded. It keeps its own EXIF, so it
   * must be re-encoded before it is published.
   */
  poster: Uint8Array | null
}

/**
 * Copy the primary tracks of an MP4 or QuickTime upload into a clean MP4.
 * `audio` keeps the sound alone; `video` keeps the picture and its sound.
 * Throws `MediaRejected` for an upload that cannot be published, and a plain
 * error if the copy holds a box outside the allowlist.
 */
export async function cleanMedia(original: Uint8Array, kind: MediaKind): Promise<CleanMedia> {
  const input = new Input({ source: new BufferSource(original), formats: [MP4, QTFF] })
  try {
    const output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    })
    const conversion = await Conversion.init({
      input,
      output,
      // the primary picture and sound; timed metadata tracks are never copied
      tracks: 'primary',
      // copy the encoded packets without decoding them; a track in another codec is refused
      copy: { mode: 'forced' },
      video: kind === 'audio' ? { discard: true } : { codec: 'avc' },
      audio: { codec: 'aac' },
      // write no tags; a null creation time zeroes the header dates
      tags: { creationTime: null },
      showWarnings: false,
    }).catch((err: unknown) => {
      throw new MediaRejected(`unreadable file: ${String(err)}`)
    })

    // Refused tracks: an HEVC picture, or a sound a video must not lose.
    for (const { track, reason } of conversion.discardedTracks) {
      if (reason === 'discarded_by_user') continue
      const codec = String(await track.getInternalCodecId())
      throw new MediaRejected(`cannot copy the ${track.type} track (${codec}, ${reason})`)
    }
    const tracks = conversion.utilizedTracks
    if (!tracks.some((track) => track.type === kind)) throw new MediaRejected(`no ${kind} track`)
    // The library copies a track's name into the new file and has no option to leave it out.
    for (const track of tracks) {
      if ((await track.getName()) !== null) throw new MediaRejected(`the ${track.type} track carries a name`)
    }
    const durationSec = await input.computeDuration(tracks)
    if (durationSec <= 0) throw new MediaRejected('no samples to copy')
    const poster = kind === 'video' ? await coverArt(input) : null

    await conversion.execute()
    const bytes = new Uint8Array(output.target.buffer!)
    const outside = boxesOutsideAllowlist(bytes)
    if (outside.length > 0) {
      throw new Error(`cleaned file holds boxes outside the allowlist: ${outside.join(', ')}`)
    }
    const video = tracks.find((track): track is InputVideoTrack => track.isVideoTrack())
    return {
      kind,
      bytes,
      durationSec,
      ...(video ? { w: await video.getDisplayWidth(), h: await video.getDisplayHeight() } : {}),
      poster,
    }
  } finally {
    input.dispose()
  }
}

async function coverArt(input: Input): Promise<Uint8Array | null> {
  const { images = [] } = await input.getMetadataTags()
  return images.find((image) => image.kind === 'coverFront')?.data ?? null
}
