#!/usr/bin/env npx tsx
/**
 * just import-photos <folder> --name "Iceland · Sep 2023"
 *   [--endpoint <url>] [--token <owner>] [--dry-run] [--concurrency 3]
 *
 * Retroactive photo import (PRD §10.1): a folder of unmodified originals
 * becomes a browsable trip. EXIF `DateTimeOriginal` (+ offset) and GPS are
 * parsed with exifr; a compressed upload variant is produced with sharp
 * (long edge 2048 px JPEG q80 — the app's Optimized mode; the original never
 * leaves the machine). Each photo's `eventId = uuidFrom(sha256(fileBytes))`,
 * so re-running the import is a no-op — idempotency doing real work.
 *
 * Deliberate deviation from §10.1(3): the PRD says tripId = "new UUID", but a
 * random id would mint a NEW trip on every invocation, breaking the §10.4
 * acceptance "re-run import → zero duplicates" across runs. Instead
 * tripId = uuidFromSha256 of the sorted per-file sha256 list, so the same
 * folder always yields the same trip (and the same trip_start/trip_end ids).
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import exifr from 'exifr'
import sharp from 'sharp'
import { envelopeSchema, uuidFromSha256, type Envelope, type JsonValue } from '@wos/shared'

const run = promisify(execFile)

export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.heic', '.heif', '.png'])

/** The app's Optimized mode: long edge 2048 px, JPEG quality 80 (PRD §10.1, D-1). */
export const UPLOAD_LONG_EDGE_PX = 2048
export const UPLOAD_JPEG_QUALITY = 80

/** Everything the planner needs about one file — extraction is impure, planning is not. */
export interface ParsedPhoto {
  /** Absolute path; stays local, only used to (re)read bytes for upload. */
  file: string
  /** uuidFrom(sha256(fileBytes)) — the idempotency key (PRD §10.1). */
  eventId: string
  /** hex sha256 of the file bytes; the tripId is derived from the sorted list of these. */
  sha256: string
  /** ISO8601 UTC, from EXIF DateTimeOriginal (+ OffsetTimeOriginal); null = unusable. */
  createdAt: string | null
  tzOffsetMin: number | null
  lat?: number
  lon?: number
  alt?: number
  /** EXIF/IPTC caption (ImageDescription / XPComment / IPTC Caption). */
  caption: string | null
  width?: number
  height?: number
}

export interface PlannedPhoto {
  envelope: Envelope
  file: string
}

export interface ImportPlan {
  tripId: string
  name: string
  tripStart: Envelope
  tripEnd: Envelope
  photos: PlannedPhoto[]
  /** One line per skipped file — no usable capture timestamp (mtime is NOT provenance). */
  warnings: string[]
  geotaggedCount: number
}

/**
 * EXIF datetimes are timezone-naive local strings ("2023:09:14 10:23:45").
 * With OffsetTimeOriginal we can anchor them to UTC; without it the local
 * time is recorded as-is with tzOffsetMin = null (never the host machine's
 * zone, never file mtime — provenance over convenience).
 */
export function parseExifDate(
  raw: string | undefined,
  offset?: string,
): { createdAt: string; tzOffsetMin: number | null } | null {
  const match = raw?.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (!match) return null
  const [, y, mo, d, h, mi, s] = match.map(Number) as number[]
  const naiveUtcMs = Date.UTC(y!, mo! - 1, d!, h, mi, s)
  if (Number.isNaN(naiveUtcMs)) return null
  const tzOffsetMin = parseUtcOffset(offset)
  if (tzOffsetMin === null) {
    return { createdAt: new Date(naiveUtcMs).toISOString(), tzOffsetMin: null }
  }
  return {
    createdAt: new Date(naiveUtcMs - tzOffsetMin * 60_000).toISOString(),
    tzOffsetMin,
  }
}

/** "+02:00" → 120, "-07:00" → -420, "Z" → 0; anything else → null. */
export function parseUtcOffset(offset: string | undefined): number | null {
  if (offset === undefined) return null
  if (/^Z$/i.test(offset.trim())) return 0
  const match = offset.trim().match(/^([+-])(\d{2}):?(\d{2})$/)
  if (!match) return null
  const sign = match[1] === '-' ? -1 : 1
  return sign * (Number(match[2]) * 60 + Number(match[3]))
}

interface ExifSummary {
  ImageDescription?: unknown
  XPComment?: unknown
  Caption?: unknown
  latitude?: number
  longitude?: number
  GPSAltitude?: number
  ExifImageWidth?: number
  ExifImageHeight?: number
}

function captionOf(exif: ExifSummary | undefined): string | null {
  for (const value of [exif?.ImageDescription, exif?.XPComment, exif?.Caption]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

/** Read + hash + EXIF-parse one file. Never throws on EXIF problems — degrades to nulls. */
export async function parsePhotoFile(file: string): Promise<ParsedPhoto> {
  const bytes = await readFile(file)
  const parsed: ParsedPhoto = {
    file,
    eventId: uuidFromSha256(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    createdAt: null,
    tzOffsetMin: null,
    caption: null,
  }

  let exif: ExifSummary | undefined
  let rawDates: { DateTimeOriginal?: string; OffsetTimeOriginal?: string } | undefined
  try {
    exif = (await exifr.parse(bytes, { iptc: true })) ?? undefined
    // Second pass without value revival: exifr turns DateTimeOriginal into a
    // Date in the HOST timezone, which would make imports machine-dependent.
    rawDates = (await exifr.parse(bytes, {
      pick: ['DateTimeOriginal', 'OffsetTimeOriginal'],
      reviveValues: false,
    })) ?? undefined
  } catch {
    // Unreadable/absent EXIF: the file will be skipped by the planner (no timestamp).
  }

  const when = parseExifDate(rawDates?.DateTimeOriginal, rawDates?.OffsetTimeOriginal)
  if (when) {
    parsed.createdAt = when.createdAt
    parsed.tzOffsetMin = when.tzOffsetMin
  }
  if (typeof exif?.latitude === 'number' && typeof exif?.longitude === 'number') {
    parsed.lat = exif.latitude
    parsed.lon = exif.longitude
    if (typeof exif.GPSAltitude === 'number') parsed.alt = exif.GPSAltitude
  }
  parsed.caption = captionOf(exif)

  try {
    const meta = await sharp(bytes).metadata()
    if (meta.width && meta.height) {
      const rotated = (meta.orientation ?? 1) >= 5
      parsed.width = rotated ? meta.height : meta.width
      parsed.height = rotated ? meta.width : meta.height
    }
  } catch {
    if (exif?.ExifImageWidth && exif.ExifImageHeight) {
      parsed.width = exif.ExifImageWidth
      parsed.height = exif.ExifImageHeight
    }
  }
  return parsed
}

/** Scan a folder (top level — Photos.app exports are flat) for importable images. */
export async function scanFolder(folder: string): Promise<ParsedPhoto[]> {
  const entries = await readdir(folder, { withFileTypes: true })
  const files = entries
    .filter((e) => e.isFile() && IMAGE_EXTENSIONS.has(extname(e.name).toLowerCase()))
    .map((e) => join(folder, e.name))
    .sort()
  const parsed: ParsedPhoto[] = []
  for (const file of files) {
    parsed.push(await parsePhotoFile(file))
  }
  return parsed
}

/**
 * Pure planning: photos in, deterministic trip out. Files without a usable
 * timestamp are skipped with a warning. Sorting is ascending by capture time
 * (sha256 tie-break so two runs are byte-identical).
 */
export function planImport(
  photos: ParsedPhoto[],
  opts: { name: string; importedAt?: string },
): ImportPlan {
  const importedAt = opts.importedAt ?? new Date().toISOString()
  const warnings: string[] = []
  const usable: (ParsedPhoto & { createdAt: string })[] = []
  for (const photo of photos) {
    if (photo.createdAt === null) {
      warnings.push(
        `skipping ${basename(photo.file)}: no EXIF DateTimeOriginal (file mtime is not provenance)`,
      )
    } else {
      usable.push(photo as ParsedPhoto & { createdAt: string })
    }
  }
  if (usable.length === 0) {
    throw new Error('no photos with a usable EXIF timestamp — nothing to import')
  }

  const ordered = [...usable].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.sha256.localeCompare(b.sha256),
  )

  // §10.1(3) deviation (see file header): deterministic tripId from content,
  // so re-running the import converges on the same trip instead of forking one.
  const tripId = uuidFromSha256(
    `wos-import-trip:${ordered.map((p) => p.sha256).sort().join('\n')}`,
  )

  const first = ordered[0]!
  const last = ordered[ordered.length - 1]!
  const marker = (type: 'trip_start' | 'trip_end', at: typeof first): Envelope =>
    envelopeSchema.parse({
      schema: 1,
      eventId: uuidFromSha256(`wos-import:${tripId}:${type}`),
      type,
      createdAt: at.createdAt,
      tzOffsetMin: at.tzOffsetMin,
      tripId,
      text: type === 'trip_start' ? opts.name : null,
      meta: { importedAt },
    })

  let geotaggedCount = 0
  const planned: PlannedPhoto[] = ordered.map((photo) => {
    const meta: Record<string, JsonValue> = { importedAt }
    if (photo.lat !== undefined && photo.lon !== undefined) {
      geotaggedCount += 1
      meta.lat = photo.lat
      meta.lon = photo.lon
      if (photo.alt !== undefined) meta.alt = photo.alt
    }
    if (photo.width !== undefined && photo.height !== undefined) {
      meta.width = photo.width
      meta.height = photo.height
    }
    return {
      file: photo.file,
      envelope: envelopeSchema.parse({
        schema: 1,
        eventId: photo.eventId,
        type: 'photo',
        createdAt: photo.createdAt,
        tzOffsetMin: photo.tzOffsetMin,
        tripId,
        text: photo.caption,
        meta,
      }),
    }
  })

  return {
    tripId,
    name: opts.name,
    tripStart: marker('trip_start', first),
    tripEnd: marker('trip_end', last),
    photos: planned,
    warnings,
    geotaggedCount,
  }
}

/** Compressed upload variant: auto-orient, long edge ≤ 2048, JPEG q80, metadata stripped. */
export async function compressPhoto(
  bytes: Buffer | Uint8Array,
): Promise<{ data: Buffer; width: number; height: number }> {
  const { data, info } = await sharp(bytes)
    .rotate() // bake EXIF orientation in, then drop the tag with the rest of the metadata
    .resize(UPLOAD_LONG_EDGE_PX, UPLOAD_LONG_EDGE_PX, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: UPLOAD_JPEG_QUALITY })
    .toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

/**
 * Decode a file sharp cannot read, such as iPhone HEIC, with the converter
 * that ships with macOS. The JPEG keeps the orientation flag.
 */
async function convertWithSips(file: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'wos-import-sips-'))
  try {
    const out = join(dir, 'converted.jpg')
    await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '95', file, '--out', out])
    return await readFile(out)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function compressFile(file: string): Promise<Buffer> {
  try {
    return (await compressPhoto(await readFile(file))).data
  } catch {
    return (await compressPhoto(await convertWithSips(file))).data
  }
}

/**
 * Write every upload variant to `dir` as `<eventId>.jpg` and return the files
 * that could not be read. It runs before the first request, because a failure
 * halfway through an import would leave an incomplete trip behind.
 */
export async function prepareUploads(photos: ParsedPhoto[], dir: string): Promise<string[]> {
  const unreadable: string[] = []
  for (const photo of photos) {
    if (photo.createdAt === null) continue // the planner skips it
    try {
      await writeFile(join(dir, `${photo.eventId}.jpg`), await compressFile(photo.file))
    } catch {
      unreadable.push(photo.file)
    }
  }
  return unreadable
}

export interface Attachment {
  data: Uint8Array
  filename: string
  contentType: string
}

export interface UploadOptions {
  endpoint: string
  token: string
  concurrency?: number
  fetchImpl?: typeof fetch
  loadAttachment: (photo: PlannedPhoto) => Promise<Attachment>
  onProgress?: (line: string) => void
}

export interface UploadSummary {
  sent: number
  duplicates: number
}

/**
 * POST the plan as PRD §3.1 multipart (`event` part + `attachment` part).
 * trip_start goes first on its own (the trip window exists before any photo
 * arrives); photos follow in chronological dispatch order with bounded
 * concurrency (splice covers any in-flight reordering); trip_end goes last.
 * A 202 with duplicate:true is success — that IS the idempotent re-run.
 */
export async function uploadPlan(plan: ImportPlan, opts: UploadOptions): Promise<UploadSummary> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const concurrency = Math.max(1, opts.concurrency ?? 3)
  const progress = opts.onProgress ?? (() => {})
  const summary: UploadSummary = { sent: 0, duplicates: 0 }

  const post = async (envelope: Envelope, attachment?: Attachment): Promise<void> => {
    const form = new FormData()
    form.append('event', JSON.stringify(envelope))
    if (attachment) {
      form.append(
        'attachment',
        // safe cast: attachment bytes always sit on a plain (non-shared) ArrayBuffer
        new Blob([attachment.data as Uint8Array<ArrayBuffer>], { type: attachment.contentType }),
        attachment.filename,
      )
    }
    const res = await fetchImpl(opts.endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}` },
      body: form,
    })
    const body = (await res.json().catch(() => ({}))) as { duplicate?: boolean; error?: string }
    if (!res.ok) {
      throw new Error(
        `${envelope.type} ${envelope.eventId}: HTTP ${res.status}${body.error ? ` — ${body.error}` : ''}`,
      )
    }
    summary.sent += 1
    if (body.duplicate === true) summary.duplicates += 1
  }

  await post(plan.tripStart)
  progress(`trip_start sent (trip ${plan.tripId})`)

  let next = 0
  let done = 0
  const workers = Array.from(
    { length: Math.min(concurrency, plan.photos.length) },
    async (): Promise<void> => {
      while (true) {
        const index = next
        next += 1
        if (index >= plan.photos.length) return
        const photo = plan.photos[index]!
        await post(photo.envelope, await opts.loadAttachment(photo))
        done += 1
        progress(`${done}/${plan.photos.length} ${basename(photo.file)}`)
      }
    },
  )
  await Promise.all(workers)

  await post(plan.tripEnd)
  progress('trip_end sent')
  return summary
}

export interface ImportArgs {
  folder: string
  name: string
  endpoint?: string
  token?: string
  dryRun: boolean
  concurrency: number
}

export function parseArgs(argv: string[]): ImportArgs {
  const result: Partial<ImportArgs> & { dryRun: boolean; concurrency: number } = {
    dryRun: false,
    concurrency: 3,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--name') result.name = argv[++i]
    else if (arg === '--endpoint') result.endpoint = argv[++i]
    else if (arg === '--token') result.token = argv[++i]
    else if (arg === '--dry-run') result.dryRun = true
    else if (arg === '--concurrency') {
      const value = Number(argv[++i])
      if (!Number.isInteger(value) || value < 1) {
        throw new Error('--concurrency must be a positive integer')
      }
      result.concurrency = value
    } else if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`)
    else if (result.folder === undefined) result.folder = arg
    else throw new Error(`unexpected extra argument: ${arg}`)
  }
  if (result.folder === undefined) throw new Error('usage: import-photos <folder> --name "…"')
  if (result.name === undefined || result.name === '') {
    throw new Error('--name is required (e.g. --name "Iceland · Sep 2023")')
  }
  return result as ImportArgs
}

function describePlan(plan: ImportPlan): string {
  const lines = [
    `trip:      ${plan.name}`,
    `tripId:    ${plan.tripId}`,
    `photos:    ${plan.photos.length} (${plan.geotaggedCount} geotagged)`,
    `range:     ${plan.tripStart.createdAt} → ${plan.tripEnd.createdAt}`,
  ]
  if (plan.warnings.length > 0) lines.push(`skipped:   ${plan.warnings.length} (see warnings)`)
  return lines.join('\n')
}

export async function importPhotos(argv: string[]): Promise<void> {
  const args = parseArgs(argv)
  const folder = resolve(args.folder)
  console.log(`scanning ${folder} …`)
  const parsed = await scanFolder(folder)
  const plan = planImport(parsed, { name: args.name })
  for (const warning of plan.warnings) console.warn(`⚠ ${warning}`)
  console.log(describePlan(plan))

  if (args.dryRun) {
    console.log('dry run — nothing sent')
    return
  }

  const endpoint = args.endpoint ?? process.env.WOS_PRODUCE_URL
  const token = args.token ?? process.env.WOS_OWNER_TOKEN
  if (!endpoint) throw new Error('--endpoint (or WOS_PRODUCE_URL) is required to upload')
  if (!token) throw new Error('--token (or WOS_OWNER_TOKEN) is required to upload')

  const uploads = await mkdtemp(join(tmpdir(), 'wos-import-uploads-'))
  let summary: UploadSummary
  try {
    console.log('converting photos …')
    const unreadable = await prepareUploads(parsed, uploads)
    if (unreadable.length > 0) {
      throw new Error(
        `cannot read:\n${unreadable.map((file) => `  ${basename(file)}`).join('\n')}\n` +
          'Convert these to JPEG or move them out of the folder, then run the import again. ' +
          'Nothing was sent.',
      )
    }
    summary = await uploadPlan(plan, {
      endpoint,
      token,
      concurrency: args.concurrency,
      onProgress: (line) => console.log(line),
      loadAttachment: async (photo) => ({
        data: await readFile(join(uploads, `${photo.envelope.eventId}.jpg`)),
        filename: `${basename(photo.file, extname(photo.file))}.jpg`,
        contentType: 'image/jpeg',
      }),
    })
  } finally {
    await rm(uploads, { recursive: true, force: true })
  }

  console.log(
    `done: ${summary.sent} accepted, ${summary.duplicates} duplicates (idempotent no-ops)`,
  )
  console.log('\nnext steps:')
  console.log(`  just publish --trip ${plan.tripId}`)
  const webBase = process.env.WOS_WEB_BASE ?? ''
  console.log(`  ${webBase}/trips/${plan.tripId}/`)
}

const invokedDirectly = process.argv[1]?.endsWith('import-photos.ts')
if (invokedDirectly) {
  importPhotos(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
