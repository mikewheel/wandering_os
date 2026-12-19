import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { createLogger, type Logger } from '@wos/shared'
import type { PublishedAsset } from './schema.js'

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

/** Publishes one photo's web+thumb variants; `null` means "no asset" (degrade, don't fail). */
export interface AssetStore {
  /**
   * `pageDir` is the page's directory in the web bucket — `trips/<tripId>`
   * for trip pages, `atlas` for stray captures (§9.7). The returned
   * src/thumb stay relative to that directory.
   */
  publishPhoto(pageDir: string, eventId: string, s3Key: string): Promise<PublishedAsset | null>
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
export const assetKeyFor = (pageDir: string, relative: string): string =>
  `${pageDir}/${relative}`

/** Both variants of one photo in the web bucket. */
export const assetKeysFor = (pageDir: string, eventId: string): string[] => [
  assetKeyFor(pageDir, srcFor(eventId)),
  assetKeyFor(pageDir, thumbFor(eventId)),
]

/** A trip page's directory in the web bucket. */
export const tripAssetDir = (tripId: string): string => `trips/${tripId}`

/** Assets are content-addressed by eventId → safe to cache forever (§9.3). */
const IMMUTABLE = 'public, max-age=31536000, immutable'

export function createS3AssetStore(config: S3AssetStoreConfig): AssetStore {
  const log = config.log ?? createLogger('publisher')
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
        await config.s3.send(
          new PutObjectCommand({
            Bucket: config.webBucket,
            Key: webKey,
            Body: variants.web,
            ContentType: 'image/jpeg',
            CacheControl: IMMUTABLE,
            Metadata: { w: String(variants.w), h: String(variants.h) },
          }),
        )
        await config.s3.send(
          new PutObjectCommand({
            Bucket: config.webBucket,
            Key: assetKeyFor(pageDir, thumb),
            Body: variants.thumb,
            ContentType: 'image/jpeg',
            CacheControl: IMMUTABLE,
            Metadata: { w: String(variants.thumbW), h: String(variants.thumbH) },
          }),
        )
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
  }
}
