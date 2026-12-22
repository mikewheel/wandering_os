import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { createLogger, type Logger } from '@wos/shared'
import {
  MAX_MEDIA_BYTES,
  MEDIA_PIPELINE_VERSION,
  MediaRejected,
  cleanMedia,
  type MediaKind,
} from './media.js'
import { publishedMediaSchema, type PublishedAsset, type PublishedMedia } from './schema.js'

/**
 * Asset pipeline (PRD §9.2): originals from the assets bucket are re-encoded
 * with sharp — 1600 px long-edge web JPEG + 320 px thumb. sharp strips ALL
 * metadata on re-encode unless `.withMetadata()` is asked for, which this
 * pipeline never does — that is the EXIF/GPS/serial strip (iPhone JPEGs embed
 * both), verified by the exiftool test. `.rotate()` bakes the EXIF
 * orientation into pixels before the tag disappears.
 */
export interface AssetVariants {
  web: Buffer
  thumb: Buffer
  w: number
  h: number
  thumbW: number
  thumbH: number
}

const LONG_EDGE_WEB = 1600
const LONG_EDGE_THUMB = 320

export async function renderAssetVariants(original: Buffer | Uint8Array): Promise<AssetVariants> {
  const base = sharp(original).rotate()
  const web = await base
    .clone()
    .resize({ width: LONG_EDGE_WEB, height: LONG_EDGE_WEB, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer({ resolveWithObject: true })
  const thumb = await base
    .clone()
    .resize({ width: LONG_EDGE_THUMB, height: LONG_EDGE_THUMB, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 75, mozjpeg: true })
    .toBuffer({ resolveWithObject: true })
  return {
    web: web.data,
    thumb: thumb.data,
    w: web.info.width,
    h: web.info.height,
    thumbW: thumb.info.width,
    thumbH: thumb.info.height,
  }
}

/** A voice note's or video's published file, and a video's cover art as its poster. */
export interface PublishedMediaFiles {
  media: PublishedMedia
  poster: PublishedAsset | null
}

/** Publishes one photo's web+thumb variants; `null` means "no asset" (degrade, don't fail). */
export interface AssetStore {
  /**
   * `pageDir` is the page's directory in the web bucket — `trips/<tripId>`
   * for trip pages, `atlas` for stray captures (§9.7). The returned
   * src/thumb stay relative to that directory.
   */
  publishPhoto(pageDir: string, eventId: string, s3Key: string): Promise<PublishedAsset | null>
  /**
   * Publishes a cleaned copy of a voice note or video (media.ts) beside the
   * photos, with a video's cover art as its poster. `null` means the event
   * publishes without its file. A store without this method publishes no media.
   */
  publishMedia?(
    pageDir: string,
    eventId: string,
    s3Key: string,
    kind: MediaKind,
  ): Promise<PublishedMediaFiles | null>
}

export interface S3AssetStoreConfig {
  s3: S3Client
  assetsBucket: string
  webBucket: string
  /**
   * Live path: skip re-encoding when the web variant already exists (its
   * dimensions ride S3 object metadata). The final pass leaves this off so
   * re-publishing overwrites.
   */
  skipExisting?: boolean
  log?: Logger
}

/** `src`/`thumb` are relative to the page's own directory. */
const srcFor = (eventId: string): string => `assets/${eventId}.jpg`
const thumbFor = (eventId: string): string => `assets/${eventId}.thumb.jpg`
const mediaFor = (eventId: string, kind: MediaKind): string =>
  `assets/${eventId}.${kind === 'audio' ? 'm4a' : 'mp4'}`
export const assetKeyFor = (pageDir: string, relative: string): string =>
  `${pageDir}/${relative}`

/**
 * Every file one event can have in the web bucket: the two JPEGs of a photo
 * or poster, and a voice note's or video's file.
 */
export const assetKeysFor = (pageDir: string, eventId: string): string[] => [
  assetKeyFor(pageDir, srcFor(eventId)),
  assetKeyFor(pageDir, thumbFor(eventId)),
  assetKeyFor(pageDir, mediaFor(eventId, 'audio')),
  assetKeyFor(pageDir, mediaFor(eventId, 'video')),
]

/** A trip page's directory in the web bucket. */
export const tripAssetDir = (tripId: string): string => `trips/${tripId}`

/** Assets are content-addressed by eventId → safe to cache forever (§9.3). */
const IMMUTABLE = 'public, max-age=31536000, immutable'

export function createS3AssetStore(config: S3AssetStoreConfig): AssetStore {
  const log = config.log ?? createLogger('publisher')

  const putJpegs = async (
    pageDir: string,
    eventId: string,
    variants: AssetVariants,
  ): Promise<void> => {
    await config.s3.send(
      new PutObjectCommand({
        Bucket: config.webBucket,
        Key: assetKeyFor(pageDir, srcFor(eventId)),
        Body: variants.web,
        ContentType: 'image/jpeg',
        CacheControl: IMMUTABLE,
        Metadata: { w: String(variants.w), h: String(variants.h) },
      }),
    )
    await config.s3.send(
      new PutObjectCommand({
        Bucket: config.webBucket,
        Key: assetKeyFor(pageDir, thumbFor(eventId)),
        Body: variants.thumb,
        ContentType: 'image/jpeg',
        CacheControl: IMMUTABLE,
        Metadata: { w: String(variants.thumbW), h: String(variants.thumbH) },
      }),
    )
  }

  const posterFor = (eventId: string, w: number, h: number): PublishedAsset => ({
    src: srcFor(eventId),
    thumb: thumbFor(eventId),
    w,
    h,
  })

  /**
   * The files this pipeline version already published for an event, read from
   * the media object's metadata. One original and one version give the same
   * bytes, so both publishers reuse them; raising `MEDIA_PIPELINE_VERSION` or
   * deleting the object publishes the file again.
   */
  const alreadyPublished = async (
    pageDir: string,
    eventId: string,
    kind: MediaKind,
  ): Promise<PublishedMediaFiles | null> => {
    const src = mediaFor(eventId, kind)
    let metadata: Record<string, string>
    try {
      const head = await config.s3.send(
        new HeadObjectCommand({ Bucket: config.webBucket, Key: assetKeyFor(pageDir, src) }),
      )
      metadata = head.Metadata ?? {}
    } catch {
      return null // not published yet
    }
    if (metadata.v !== MEDIA_PIPELINE_VERSION) return null
    const media = publishedMediaSchema.safeParse({
      kind,
      src,
      durationSec: Number(metadata.d),
      ...(kind === 'video' ? { w: Number(metadata.w), h: Number(metadata.h) } : {}),
    })
    if (!media.success) return null
    const pw = Number(metadata.pw)
    const ph = Number(metadata.ph)
    return { media: media.data, poster: pw > 0 && ph > 0 ? posterFor(eventId, pw, ph) : null }
  }

  return {
    async publishPhoto(pageDir, eventId, s3Key) {
      const src = srcFor(eventId)
      const thumb = thumbFor(eventId)
      const webKey = assetKeyFor(pageDir, src)

      if (config.skipExisting) {
        try {
          const head = await config.s3.send(
            new HeadObjectCommand({ Bucket: config.webBucket, Key: webKey }),
          )
          const w = Number(head.Metadata?.w)
          const h = Number(head.Metadata?.h)
          if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
            return { src, thumb, w, h }
          }
        } catch {
          // not published yet — fall through to encode
        }
      }

      try {
        const original = await config.s3.send(
          new GetObjectCommand({ Bucket: config.assetsBucket, Key: s3Key }),
        )
        const bytes = await original.Body!.transformToByteArray()
        const variants = await renderAssetVariants(bytes)
        await putJpegs(pageDir, eventId, variants)
        return { src, thumb, w: variants.w, h: variants.h }
      } catch (err) {
        // One corrupt/missing photo must not sink the page — publish without it.
        log.warn('asset publish failed — event publishes without its asset', {
          pageDir,
          eventId,
          s3Key,
          err,
        })
        return null
      }
    },

    async publishMedia(pageDir, eventId, s3Key, kind) {
      try {
        const current = await alreadyPublished(pageDir, eventId, kind)
        if (current) return current

        // The copy is made in memory, so the size is checked before the download.
        const head = await config.s3.send(
          new HeadObjectCommand({ Bucket: config.assetsBucket, Key: s3Key }),
        )
        const size = head.ContentLength ?? 0
        if (size > MAX_MEDIA_BYTES) {
          throw new MediaRejected(
            `the original is ${size} bytes, over the limit of ${MAX_MEDIA_BYTES}`,
          )
        }
        const original = await config.s3.send(
          new GetObjectCommand({ Bucket: config.assetsBucket, Key: s3Key }),
        )
        const clean = await cleanMedia(await original.Body!.transformToByteArray(), kind)
        const durationSec = Math.max(0.1, Math.round(clean.durationSec * 10) / 10)

        // Cover art keeps its own EXIF until it is re-encoded like a photo.
        let poster: PublishedAsset | null = null
        if (clean.poster) {
          const variants = await renderAssetVariants(clean.poster)
          await putJpegs(pageDir, eventId, variants)
          poster = posterFor(eventId, variants.w, variants.h)
        }

        const src = mediaFor(eventId, kind)
        const media: PublishedMedia =
          kind === 'audio'
            ? { kind, src, durationSec }
            : { kind, src, durationSec, w: clean.w!, h: clean.h! }
        // Written last: its version marks a complete set of files.
        await config.s3.send(
          new PutObjectCommand({
            Bucket: config.webBucket,
            Key: assetKeyFor(pageDir, src),
            Body: clean.bytes,
            ContentType: kind === 'audio' ? 'audio/mp4' : 'video/mp4',
            CacheControl: IMMUTABLE,
            Metadata: {
              v: MEDIA_PIPELINE_VERSION,
              d: String(durationSec),
              ...(media.kind === 'video' ? { w: String(media.w), h: String(media.h) } : {}),
              ...(poster ? { pw: String(poster.w), ph: String(poster.h) } : {}),
            },
          }),
        )
        return { media, poster }
      } catch (err) {
        // A file that cannot be cleaned leaves its event on the page without a player.
        log.warn('media publish failed — event publishes without its file', {
          pageDir,
          eventId,
          s3Key,
          kind,
          err,
        })
        return null
      }
    },
  }
}
