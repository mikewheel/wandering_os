import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  type S3Client,
  type Tag,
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

/** What the web bucket holds under an event's media key (`storedMedia` below). */
interface StoredMedia {
  files: PublishedMediaFiles | null
  /** A video of this version whose poster is incomplete, as its files without the poster. */
  withoutPoster?: PublishedMediaFiles
  stale: boolean
  /** The ETag of the object read, which a delete of a stale copy is conditional on. */
  etag?: string
}

/** An object in the web bucket, as a HEAD reads it. S3 sends an ETag with every HEAD. */
interface WebObject {
  metadata: Record<string, string>
  etag: string | undefined
}

/** A voice note or video to publish, as its log lines name it. */
type MediaFile = { pageDir: string; eventId: string; s3Key: string; kind: MediaKind }

/**
 * Publishes one photo's web+thumb variants; `null` means "no asset" (degrade, don't fail).
 * Both methods call `onMade` once they have made an event's files and stored
 * them. Files that an earlier publish stored are used without a call.
 */
export interface AssetStore {
  /**
   * `pageDir` is the page's directory in the web bucket — `trips/<tripId>`
   * for trip pages, `atlas` for stray captures (§9.7). The returned
   * src/thumb stay relative to that directory.
   */
  publishPhoto(
    pageDir: string,
    eventId: string,
    s3Key: string,
    onMade?: () => void,
  ): Promise<PublishedAsset | null>
  /**
   * Publishes a cleaned copy of a voice note or video (media.ts) beside the
   * photos, with a video's cover art as its poster. `null` means the event
   * publishes without its file, and a copy another pipeline version stored
   * is deleted unless its bytes changed since it was read; a failed read or
   * delete of that copy rejects. A file the cleaner refuses is recorded on
   * its original, and later publishes return `null` without reading it. A
   * store without this method publishes no media.
   */
  publishMedia?(
    pageDir: string,
    eventId: string,
    s3Key: string,
    kind: MediaKind,
    onMade?: () => void,
  ): Promise<PublishedMediaFiles | null>
}

/** The files of one page. The store is asked for each event once, however often the page is built. */
export interface PageFiles {
  photo(eventId: string, s3Key: string): Promise<PublishedAsset | null>
  /**
   * The cleaned copy of a voice note or video. An event without an original
   * publishes as text, with the same warning the store logs for a file it
   * cannot publish.
   */
  media(eventId: string, s3Key: string | null, kind: MediaKind): Promise<PublishedMediaFiles | null>
  /** The number of events whose files the store made for this page. */
  made(): number
}

export function createPageFiles(store: AssetStore, pageDir: string, log?: Logger): PageFiles {
  const photos = new Map<string, Promise<PublishedAsset | null>>()
  const recordings = new Map<string, Promise<PublishedMediaFiles | null>>()
  const once = <T>(files: Map<string, T>, eventId: string, publish: () => T): T => {
    const published = files.get(eventId) ?? publish()
    files.set(eventId, published)
    return published
  }
  let made = 0
  const onMade = (): void => {
    made += 1
  }
  return {
    photo: (eventId, s3Key) =>
      once(photos, eventId, () => store.publishPhoto(pageDir, eventId, s3Key, onMade)),
    media: (eventId, s3Key, kind) =>
      once(recordings, eventId, async () => {
        if (s3Key === null) {
          log?.warn('media publish failed — event publishes without its file', {
            pageDir,
            eventId,
            kind,
            err: 'the event has no file',
          })
          return null
        }
        return (await store.publishMedia?.(pageDir, eventId, s3Key, kind, onMade)) ?? null
      }),
    made: () => made,
  }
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

/**
 * The tag on an original in the assets bucket that records a refusal by the
 * cleaner. Its value is the `MEDIA_PIPELINE_VERSION` that refused the file,
 * so a raised version reads the file again. A multipart re-send of the
 * event replaces the object and its tags; a file attached through an upload
 * link keeps both.
 */
const REFUSED_TAG = 'wos-media-refused'

/**
 * The errors S3 answers a conditional delete with when the object's bytes
 * changed since it was read (412), when a write or delete of it finished
 * during the delete (409), or when it is gone (404, `NotFound` when the
 * answer has no body).
 */
const CHANGED_SINCE_READ = new Set([
  'PreconditionFailed',
  'ConditionalRequestConflict',
  'NoSuchKey',
  'NotFound',
])

export function createS3AssetStore(config: S3AssetStoreConfig): AssetStore {
  const log = config.log ?? createLogger('publisher')

  /** `metadata` is added to each JPEG's own size, such as a poster's pipeline version. */
  const putJpegs = async (
    pageDir: string,
    eventId: string,
    variants: AssetVariants,
    metadata: Record<string, string> = {},
  ): Promise<void> => {
    await config.s3.send(
      new PutObjectCommand({
        Bucket: config.webBucket,
        Key: assetKeyFor(pageDir, srcFor(eventId)),
        Body: variants.web,
        ContentType: 'image/jpeg',
        CacheControl: IMMUTABLE,
        Metadata: { ...metadata, w: String(variants.w), h: String(variants.h) },
      }),
    )
    await config.s3.send(
      new PutObjectCommand({
        Bucket: config.webBucket,
        Key: assetKeyFor(pageDir, thumbFor(eventId)),
        Body: variants.thumb,
        ContentType: 'image/jpeg',
        CacheControl: IMMUTABLE,
        Metadata: { ...metadata, w: String(variants.thumbW), h: String(variants.thumbH) },
      }),
    )
  }

  const posterFor = (eventId: string, w: number, h: number): PublishedAsset => ({
    src: srcFor(eventId),
    thumb: thumbFor(eventId),
    w,
    h,
  })

  /** The keys of the two JPEGs of a video's poster. */
  const posterKeysFor = (pageDir: string, eventId: string): string[] =>
    [srcFor(eventId), thumbFor(eventId)].map((src) => assetKeyFor(pageDir, src))

  /** An object in the web bucket, `null` when there is none. Any other failed read rejects. */
  const webObject = async (key: string): Promise<WebObject | null> => {
    try {
      const head = await config.s3.send(new HeadObjectCommand({ Bucket: config.webBucket, Key: key }))
      return { metadata: head.Metadata ?? {}, etag: head.ETag }
    } catch (err) {
      // the name the SDK gives a 404 on a HEAD
      if ((err as Error).name === 'NotFound') return null
      throw err
    }
  }

  /**
   * What an earlier publish stored for an event, read from the media object's
   * metadata. `files` is set when this pipeline version wrote it, and wrote
   * both JPEGs of the poster a video's object names: one original and one
   * version give the same bytes, so both publishers reuse them, and raising
   * `MEDIA_PIPELINE_VERSION` or deleting the object publishes the file
   * again. `withoutPoster` holds a video of this version whose poster JPEGs
   * are not both from this version, which a publish cleans again. `stale`
   * marks an object from another version, or one whose metadata cannot be
   * parsed. A missing object is none of these, and a read that fails for
   * another reason rejects.
   */
  const storedMedia = async (
    pageDir: string,
    eventId: string,
    kind: MediaKind,
  ): Promise<StoredMedia> => {
    const src = mediaFor(eventId, kind)
    const object = await webObject(assetKeyFor(pageDir, src))
    if (object === null) return { files: null, stale: false }
    const { metadata, etag } = object
    if (metadata.v !== MEDIA_PIPELINE_VERSION) return { files: null, stale: true, etag }
    const media = publishedMediaSchema.safeParse({
      kind,
      src,
      durationSec: Number(metadata.d),
      ...(kind === 'video' ? { w: Number(metadata.w), h: Number(metadata.h) } : {}),
    })
    if (!media.success) return { files: null, stale: true, etag }
    const pw = Number(metadata.pw)
    const ph = Number(metadata.ph)
    if (!(pw > 0 && ph > 0)) return { files: { media: media.data, poster: null }, stale: false, etag }
    // A removal of another version's poster can delete this version's JPEGs
    // after the video was stored (`deleteIfUnchanged`).
    const jpegs = await Promise.all(posterKeysFor(pageDir, eventId).map((key) => webObject(key)))
    if (jpegs.some((jpeg) => jpeg?.metadata.v !== MEDIA_PIPELINE_VERSION)) {
      return { files: null, withoutPoster: { media: media.data, poster: null }, stale: false, etag }
    }
    return { files: { media: media.data, poster: posterFor(eventId, pw, ph) }, stale: false, etag }
  }

  /**
   * Deletes an object of the web bucket if it still has `etag`, the ETag of
   * the read that found it stale, and says whether it did. An object whose
   * bytes changed since that read, that is being written or that is gone
   * stays as it is (`CHANGED_SINCE_READ`). Any other failed delete throws.
   *
   * The ETag is a hash of the bytes alone, so a copy of this version stored
   * since the read with the bytes of the stale one is deleted. The next
   * publish stores it again: it finds the media object missing, or the
   * video's poster incomplete (`storedMedia`).
   */
  const deleteIfUnchanged = async (key: string, etag: string | undefined): Promise<boolean> => {
    try {
      await config.s3.send(
        new DeleteObjectCommand({ Bucket: config.webBucket, Key: key, IfMatch: etag }),
      )
      return true
    } catch (err) {
      if (CHANGED_SINCE_READ.has((err as Error).name)) return false
      throw err
    }
  }

  /**
   * Deletes each poster JPEG of a video that another pipeline version put,
   * read just before its delete, and returns the keys it deleted. A JPEG that
   * this read finds from this version stays: another publisher of this
   * version puts the poster before its video. A failed read or delete throws.
   */
  const removeStalePoster = async (pageDir: string, eventId: string): Promise<string[]> => {
    const removed: string[] = []
    for (const key of posterKeysFor(pageDir, eventId)) {
      const object = await webObject(key)
      if (object === null || object.metadata.v === MEDIA_PIPELINE_VERSION) continue
      if (await deleteIfUnchanged(key, object.etag)) removed.push(key)
    }
    return removed
  }

  /**
   * Deletes the files another pipeline version stored for an event: a
   * video's poster (`removeStalePoster`), then the media object if it is
   * still stale when read just before its delete. A copy of this version
   * that this read finds stays, because a delete conditional on its ETag
   * would also take a copy that another publish of this version stores with
   * the same bytes. It is returned, without the poster when the poster is
   * incomplete, which the next publish repairs from the original. When the
   * delete finds the object's bytes changed since that read, the object is
   * read again. The media object goes last because its version marks a
   * complete set, so a removal cut short leaves it stale and the next
   * publish finishes the removal. A failed read, or a delete that fails for
   * another reason than a change, throws, so the publish fails instead of
   * leaving a stale file public.
   */
  const removeStale = async (
    pageDir: string,
    eventId: string,
    kind: MediaKind,
  ): Promise<PublishedMediaFiles | null> => {
    const removed = kind === 'video' ? await removeStalePoster(pageDir, eventId) : []
    let stored = await storedMedia(pageDir, eventId, kind)
    if (stored.stale) {
      const key = assetKeyFor(pageDir, mediaFor(eventId, kind))
      if (await deleteIfUnchanged(key, stored.etag)) removed.push(key)
      else stored = await storedMedia(pageDir, eventId, kind)
    }
    if (removed.length > 0) log.warn('stale media removed', { pageDir, eventId, kind, removed })
    return stored.files ?? stored.withoutPoster ?? null
  }

  /** The tags of an original in the assets bucket. */
  const originalTags = async (s3Key: string): Promise<Tag[]> => {
    const tagging = await config.s3.send(
      new GetObjectTaggingCommand({ Bucket: config.assetsBucket, Key: s3Key }),
    )
    return tagging.TagSet ?? []
  }

  /**
   * Adds to `tags`, the tags the original carries, a record that this
   * pipeline version refused the file, so later publishes leave it unread.
   * A tag write replaces the whole set. A failed write is logged, and the
   * next publish reads the file again.
   */
  const recordRefusal = async (file: MediaFile, tags: Tag[]): Promise<void> => {
    try {
      await config.s3.send(
        new PutObjectTaggingCommand({
          Bucket: config.assetsBucket,
          Key: file.s3Key,
          Tagging: {
            TagSet: [
              ...tags.filter((tag) => tag.Key !== REFUSED_TAG),
              { Key: REFUSED_TAG, Value: MEDIA_PIPELINE_VERSION },
            ],
          },
        }),
      )
    } catch (err) {
      log.warn('media refusal not recorded — the next publish reads the file again', { ...file, err })
    }
  }

  /**
   * Cleans an event's original into the web bucket and returns its files.
   * `oldFiles` marks a bucket that may hold files from another pipeline
   * version, whose poster JPEGs are deleted when the new copy has no poster.
   * Throws `MediaRejected` for a file over `MAX_MEDIA_BYTES` or one the
   * cleaner refuses, and the error of any read or write that fails.
   */
  const copyMedia = async (file: MediaFile, oldFiles: boolean): Promise<PublishedMediaFiles> => {
    const { pageDir, eventId, s3Key, kind } = file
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

    // Cover art keeps its own EXIF until it is re-encoded like a photo. A
    // video whose cover art cannot be decoded publishes without a poster.
    let poster: PublishedAsset | null = null
    if (clean.poster) {
      const variants = await renderAssetVariants(clean.poster).catch((err: unknown) => {
        log.warn('video poster failed — video publishes without a poster', { pageDir, eventId, s3Key, err })
        return null
      })
      if (variants) {
        await putJpegs(pageDir, eventId, variants, { v: MEDIA_PIPELINE_VERSION })
        poster = posterFor(eventId, variants.w, variants.h)
      }
    }
    // A poster from another version leaves the bucket when this copy has
    // none, before the video, whose version would mark the set complete.
    if (kind === 'video' && !poster && oldFiles) {
      const removed = await removeStalePoster(pageDir, eventId)
      if (removed.length > 0) log.warn('stale media removed', { pageDir, eventId, kind, removed })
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
  }

  /**
   * Ends a publish that made no copy of an event's file, and logs `err`, the
   * reason. When `oldFiles` marks a bucket that may hold files from another
   * version of the cleaner, they leave it as well, because a fault in what
   * that version kept may be why the version was raised. A copy of this
   * version that another publish stored is published instead, without the
   * poster when the poster is incomplete.
   */
  const publishWithoutCopy = async (
    file: MediaFile,
    oldFiles: boolean,
    err: unknown,
  ): Promise<PublishedMediaFiles | null> => {
    let files: PublishedMediaFiles | null = null
    try {
      if (oldFiles) files = await removeStale(file.pageDir, file.eventId, file.kind)
    } finally {
      log.warn(
        files
          ? 'media publish failed — event publishes the copy another publish stored'
          : 'media publish failed — event publishes without its file',
        { ...file, err },
      )
    }
    return files
  }

  return {
    async publishPhoto(pageDir, eventId, s3Key, onMade) {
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
        onMade?.()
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

    async publishMedia(pageDir, eventId, s3Key, kind, onMade) {
      // A copy whose metadata cannot be read counts as stale.
      const stored = await storedMedia(pageDir, eventId, kind).catch(
        (): StoredMedia => ({ files: null, stale: true }),
      )
      if (stored.files) return stored.files
      // The bucket may hold files from another version: a stale copy, or a
      // poster JPEG beside a video of this version.
      const oldFiles = stored.stale || stored.withoutPoster !== undefined
      const file: MediaFile = { pageDir, eventId, s3Key, kind }
      let tags: Tag[]
      try {
        tags = await originalTags(s3Key)
      } catch (err) {
        return publishWithoutCopy(file, oldFiles, err)
      }
      if (tags.some((tag) => tag.Key === REFUSED_TAG && tag.Value === MEDIA_PIPELINE_VERSION)) {
        // The publish that recorded the refusal logged its reason. A removal
        // that fails the publish logs the line as well, so that the failure
        // has a line that names the event.
        let files: PublishedMediaFiles | null = null
        try {
          if (oldFiles) files = await removeStale(pageDir, eventId, kind)
        } finally {
          if (!files) log.info('media refused earlier — event publishes without its file', file)
        }
        return files
      }
      try {
        const files = await copyMedia(file, oldFiles)
        onMade?.()
        return files
      } catch (err) {
        // A file that cannot be cleaned leaves its event on the page without a player.
        if (err instanceof MediaRejected) await recordRefusal(file, tags)
        return publishWithoutCopy(file, oldFiles, err)
      }
    },
  }
}
