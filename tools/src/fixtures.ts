/**
 * tools/src/fixtures.ts — deterministic fixture trips for the web viewer (PRD §9).
 *
 * Emits `web/public/fixtures/{sf-archived,sf-live,sf-video}/{data.json,live.json}`,
 * the files under each trip's `assets/`, an index.json, and the files that the
 * hand-written `atlas/data.json` names, in the exact publisher output shape of
 * PRD §9.2/§9.3/§9.7, so the frontend builds and tests fully offline.
 *
 * Run:  npx tsx tools/src/fixtures.ts
 *
 * Output is byte-identical on every run: seeded PRNG (mulberry32), fixed base
 * dates, deterministic ids via sha256-derived UUIDs from @wos/shared, pictures
 * computed pixel by pixel, and recordings copied from `tools/fixture-media/`.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { haversineMeters, uuidFromSha256 } from '@wos/shared'
import sharp from 'sharp'

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'public', 'fixtures')
/** Recordings the fixtures publish; see the README there. */
const MEDIA_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'fixture-media')

const WALK_SPEED_MPS = 1.25
const SF_TZ_OFFSET_MIN = -420 // PDT

type LonLat = [number, number]

interface WaypointSpec {
  c: LonLat
  /** Dwell at this waypoint → a `stays` entry + a time gap in the track. */
  stayMin?: number
}

interface ContentEventSpec {
  /** Position along the route as a fraction of total fixes. */
  frac: number
  type: 'photo' | 'note' | 'audio' | 'video'
  text: string
  /** This event is an `@bot` ask; `reply` is the bot_reply that follows it. */
  reply?: string
  /**
   * Photos only. The picture is written under `assets/` and the event gets
   * paths relative to the trip directory, as the publisher writes them. Other
   * photos are picsum.photos URLs.
   */
  local?: boolean
  /**
   * Voice notes and videos only. The file is copied under `assets/` and the
   * event gets `media`; a video also gets its poster as `asset`.
   */
  recording?: Recording
  /** Voice notes only. */
  transcript?: string
}

interface TripSpec {
  slug: string
  name: string
  summary: string
  status: 'live' | 'archived'
  startedAt: string
  seed: number
  targetFixes: number
  waypoints: WaypointSpec[]
  events: ContentEventSpec[]
  /** Left out of `index.json`, the footer's trip list. */
  unlisted?: boolean
}

interface PublishedEvent {
  id: string
  type: string
  t: string
  text: string | null
  coords: LonLat | null
  asset: { src: string; thumb: string; w: number; h: number } | null
  replyTo: string | null
  media?: PublishedMedia
  transcript?: string
}

type PublishedMedia =
  | { kind: 'audio'; src: string; durationSec: number }
  | { kind: 'video'; src: string; durationSec: number; w: number; h: number }

interface Stay {
  coords: LonLat
  start: string
  end: string
  durationMin: number
}

/** Small, fast, deterministic PRNG. */
function mulberry32(seed: number): () => number {
  let a = seed | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6
const iso = (ms: number): string => new Date(ms).toISOString()

/** A photo hosted by picsum.photos — seeded, so reruns emit identical URLs. */
function photoAsset(slug: string, n: number): PublishedEvent['asset'] {
  const shapes = [
    { w: 1600, h: 1200, tw: 320, th: 240 },
    { w: 1200, h: 1600, tw: 240, th: 320 },
    { w: 1600, h: 1067, tw: 320, th: 213 },
  ] as const
  const s = shapes[n % shapes.length]!
  const seed = `wos-${slug}-${n}`
  return {
    src: `https://picsum.photos/seed/${seed}/${s.w}/${s.h}`,
    thumb: `https://picsum.photos/seed/${seed}/${s.tw}/${s.th}`,
    w: s.w,
    h: s.h,
  }
}

/** A picture the script draws: its pixel size, its thumbnail's, and how to draw it at either. */
interface LocalPicture {
  w: number
  h: number
  tw: number
  th: number
  /** raw RGB pixels at `w` × `h` */
  draw: (w: number, h: number) => Buffer
}

/** A picture in the page's `assets/` folder, at the paths the publisher gives a photo or poster. */
function localAsset(eventId: string, picture: LocalPicture): NonNullable<PublishedEvent['asset']> {
  return {
    src: `assets/${eventId}.jpg`,
    thumb: `assets/${eventId}.thumb.jpg`,
    w: picture.w,
    h: picture.h,
  }
}

type Rgb = [number, number, number]

/** A street canyon at golden hour, as raw RGB pixels. */
function drawStreetCanyon(w: number, h: number): Buffer {
  const horizon = 0.64
  const skyTop: Rgb = [38, 52, 96]
  const skyLow: Rgb = [247, 166, 92]
  const sun: Rgb = [255, 226, 160]
  const wallNear: Rgb = [30, 26, 32]
  const wallFar: Rgb = [120, 82, 70]
  const street: Rgb = [44, 39, 38]
  // extra height of each building block, as a fraction of the frame
  const roofs = [0, 0.1, 0.02, 0.16, 0.06, 0.2, 0.04, 0.12]
  const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ]

  const pixels = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w
      const v = (y + 0.5) / h
      // 0 at the vanishing point, 1 at the left and right edges of the frame
      const d = Math.abs(u - 0.5) * 2
      const near = Math.max(0, (d - 0.1) / 0.9)
      const glow = Math.exp(-3 * (((u - 0.5) * 2.4) ** 2 + ((v - horizon) * 3.2) ** 2))
      const block = Math.min(roofs.length - 1, Math.floor(near * roofs.length))
      const extra = roofs[(block + (u < 0.5 ? 0 : 3)) % roofs.length]!
      const roof = horizon - (horizon - 0.03 + extra) * near
      const base = horizon + (1 - horizon) * near
      let color: Rgb
      if (near > 0 && v > roof && v < base) {
        color = mix(wallFar, wallNear, near)
        // the edge of each block that faces the sun
        if (near * roofs.length - block < 0.12) color = mix(color, sun, 0.18 * (1 - near))
      } else if (v >= horizon) {
        const depth = (v - horizon) / (1 - horizon)
        color = mix(mix(street, skyLow, 0.35 * (1 - depth)), sun, 0.5 * glow)
        // the sun's reflection down the middle of the street
        if (d < 0.05 + 0.1 * depth) color = mix(color, sun, 0.33 - 0.25 * depth)
      } else {
        color = mix(mix(skyTop, skyLow, (v / horizon) ** 1.6), sun, glow)
      }
      pixels.set(color.map(Math.round), (y * w + x) * 3)
    }
  }
  return pixels
}

/**
 * The first frame of `clip-h264.mp4`, a test pattern: red is x + y, green is
 * y and blue is x, each wrapping at 256.
 */
function drawClipFrame(w: number, h: number): Buffer {
  const pixels = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      pixels.set([(x + y) % 256, y % 256, x % 256], (y * w + x) * 3)
    }
  }
  return pixels
}

/** The photo the fixtures publish themselves. */
const STREET_CANYON: LocalPicture = { w: 600, h: 400, tw: 320, th: 213, draw: drawStreetCanyon }

/** The cover art of `clip-h264.mp4`, at the sizes the publisher gives a 320 × 240 poster. */
const CLIP_FRAME: LocalPicture = { w: 320, h: 240, tw: 320, th: 240, draw: drawClipFrame }

/** Writes a picture and its thumbnail as JPEGs, at paths relative to the page's directory. */
async function writePicture(
  pageDir: string,
  paths: { src: string; thumb: string },
  picture: LocalPicture,
): Promise<void> {
  const jpeg = (w: number, h: number): Promise<Buffer> =>
    sharp(picture.draw(w, h), { raw: { width: w, height: h, channels: 3 } })
      .jpeg({ quality: 80 })
      .toBuffer()
  mkdirSync(dirname(join(pageDir, paths.src)), { recursive: true })
  writeFileSync(join(pageDir, paths.src), await jpeg(picture.w, picture.h))
  writeFileSync(join(pageDir, paths.thumb), await jpeg(picture.tw, picture.th))
}

/** A recording in `tools/fixture-media/` and what the publisher writes for it. */
type Recording =
  | {
      file: string
      kind: 'audio'
      /** rounded to 0.1 s, as the publisher rounds it */
      durationSec: number
    }
  | {
      file: string
      kind: 'video'
      durationSec: number
      /** the picture's display size */
      w: number
      h: number
      /** the cover art, which the publisher writes as the event's `asset` */
      poster: LocalPicture
    }

/** A 3-second AAC tone. */
const VOICE_NOTE: Recording = { file: 'tone.m4a', kind: 'audio', durationSec: 3 }

/** A 3-second H.264 test pattern with an AAC tone. */
const CLIP: Recording = {
  file: 'clip-h264.mp4',
  kind: 'video',
  durationSec: 3,
  w: 320,
  h: 240,
  poster: CLIP_FRAME,
}

/** The path the publisher gives a voice note's or video's file. */
const mediaPath = (eventId: string, kind: Recording['kind']): string =>
  `assets/${eventId}.${kind === 'audio' ? 'm4a' : 'mp4'}`

/** Copies a recording to a path relative to the page's directory. */
function copyRecording(pageDir: string, src: string, recording: Recording): void {
  mkdirSync(dirname(join(pageDir, src)), { recursive: true })
  copyFileSync(join(MEDIA_DIR, recording.file), join(pageDir, src))
}

interface Track {
  fixes: { c: LonLat; t: number }[]
  stays: Stay[]
  meters: number
}

/**
 * Interpolate a street-scale walking track through the waypoints: fixes are
 * distance-proportional with seeded GPS jitter (±~4 m); waypoint dwells insert
 * a time gap and emit a stay.
 */
function buildTrack(spec: TripSpec, rng: () => number): Track {
  const segMeters: number[] = []
  let total = 0
  for (let i = 0; i < spec.waypoints.length - 1; i++) {
    const a = spec.waypoints[i]!.c
    const b = spec.waypoints[i + 1]!.c
    const d = haversineMeters(a[1], a[0], b[1], b[0])
    segMeters.push(d)
    total += d
  }

  const jitter = () => (rng() - 0.5) * 8e-5
  const point = (a: LonLat, b: LonLat, f: number): LonLat => [
    round6(a[0] + (b[0] - a[0]) * f + jitter()),
    round6(a[1] + (b[1] - a[1]) * f + jitter()),
  ]

  let tMs = Date.parse(spec.startedAt)
  const fixes: Track['fixes'] = [{ c: point(spec.waypoints[0]!.c, spec.waypoints[0]!.c, 0), t: tMs }]
  const stays: Stay[] = []

  for (let i = 0; i < segMeters.length; i++) {
    const a = spec.waypoints[i]!
    const b = spec.waypoints[i + 1]!
    const d = segMeters[i]!
    const n = Math.max(1, Math.round((spec.targetFixes - 1) * (d / total)))
    for (let k = 1; k <= n; k++) {
      tMs += ((d / n / WALK_SPEED_MPS) * (0.92 + 0.16 * rng())) * 1000
      fixes.push({ c: point(a.c, b.c, k / n), t: Math.round(tMs) })
      tMs = Math.round(tMs)
    }
    if (b.stayMin) {
      const start = tMs
      const end = tMs + b.stayMin * 60_000
      stays.push({
        coords: [round6(b.c[0]), round6(b.c[1])],
        start: iso(start),
        end: iso(end),
        durationMin: b.stayMin,
      })
      tMs = end
    }
  }
  return { fixes, stays, meters: total }
}

function generateTrip(spec: TripSpec): {
  data: unknown
  live: unknown
  /** Pictures to draw, by the paths the event names. */
  pictures: { asset: { src: string; thumb: string }; picture: LocalPicture }[]
  /** Recordings to copy, by the path the event names. */
  recordings: { src: string; recording: Recording }[]
  summaryLine: string
} {
  const rng = mulberry32(spec.seed)
  const track = buildTrack(spec, rng)
  const idOf = (name: string) => uuidFromSha256(`wos-fixture:${spec.slug}:${name}`)
  const fixAt = (frac: number) =>
    track.fixes[Math.min(track.fixes.length - 1, Math.round(frac * (track.fixes.length - 1)))]!

  const events: PublishedEvent[] = []
  const first = track.fixes[0]!
  events.push({
    id: idOf('trip_start'),
    type: 'trip_start',
    t: iso(first.t),
    text: null,
    coords: first.c,
    asset: null,
    replyTo: null,
  })

  let photoN = 0
  const pictures: { asset: { src: string; thumb: string }; picture: LocalPicture }[] = []
  const recordings: { src: string; recording: Recording }[] = []
  spec.events.forEach((es, i) => {
    const fx = fixAt(es.frac)
    const t = fx.t + 30_000
    const id = idOf(`ev${i}:${es.type}`)
    let asset: PublishedEvent['asset'] = null
    if (es.type === 'photo') {
      // every photo takes a number, so the picsum URLs hold when one photo becomes local
      const hosted = photoAsset(spec.slug, photoN++)
      if (es.local) {
        asset = localAsset(id, STREET_CANYON)
        pictures.push({ asset, picture: STREET_CANYON })
      } else {
        asset = hosted
      }
    }
    let media: PublishedMedia | undefined
    const recording = es.recording
    if (recording) {
      const src = mediaPath(id, recording.kind)
      recordings.push({ src, recording })
      if (recording.kind === 'audio') {
        media = { kind: 'audio', src, durationSec: recording.durationSec }
      } else {
        const { durationSec, w, h, poster } = recording
        media = { kind: 'video', src, durationSec, w, h }
        asset = localAsset(id, poster)
        pictures.push({ asset, picture: poster })
      }
    }
    events.push({
      id,
      type: es.type,
      t: iso(t),
      text: es.text,
      coords: fx.c,
      asset,
      replyTo: null,
      ...(media ? { media } : {}),
      ...(es.transcript ? { transcript: es.transcript } : {}),
    })
    if (es.reply) {
      events.push({
        id: idOf(`ev${i}:bot_reply`),
        type: 'bot_reply',
        t: iso(t + 95_000),
        text: es.reply,
        coords: fx.c,
        asset: null,
        replyTo: id,
      })
    }
  })

  let endedAt: string | null = null
  if (spec.status === 'archived') {
    const last = track.fixes[track.fixes.length - 1]!
    endedAt = iso(last.t + 120_000)
    events.push({
      id: idOf('trip_end'),
      type: 'trip_end',
      t: endedAt,
      text: null,
      coords: last.c,
      asset: null,
      replyTo: null,
    })
  }

  events.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))

  const localDays = new Set(
    [...track.fixes.map((f) => f.t), ...events.map((e) => Date.parse(e.t))].map((ms) =>
      new Date(ms + SF_TZ_OFFSET_MIN * 60_000).toISOString().slice(0, 10),
    ),
  )
  const stats = {
    km: Math.round(track.meters / 100) / 10,
    days: localDays.size,
    events: track.fixes.length + events.length,
  }

  const head = events[events.length - 1]!
  const data = {
    trip: {
      id: idOf('trip'),
      name: spec.name,
      startedAt: spec.startedAt,
      endedAt,
      tzOffsetMin: SF_TZ_OFFSET_MIN,
      summary: spec.summary,
      status: spec.status,
      stats,
    },
    route: {
      type: 'LineString',
      coordinates: track.fixes.map((f) => f.c),
    },
    stays: track.stays,
    events,
  }
  const live = {
    status: spec.status,
    lastEventAt: head.t,
    headEventId: head.id,
    stats,
  }
  const summaryLine = `${spec.slug}: ${track.fixes.length} fixes · ${events.length} events · ${track.stays.length} stays · ${stats.km} km · ${stats.days} day(s)`
  return { data, live, pictures, recordings, summaryLine }
}

// ---------------------------------------------------------------------------
// Trip specs — plausible street-scale SF coordinates around Moscone / SoMa /
// the Embarcadero. Fixed base dates; never derived from the clock.
// ---------------------------------------------------------------------------

const ARCHIVED: TripSpec = {
  slug: 'sf-archived',
  name: 'SF · Jun 2026',
  summary:
    'One long day on foot from Moscone to the piers and back — badge lines, bridge light, ' +
    'a $9 coffee defended on the record, and the discovery that the Yerba Buena lawn is ' +
    'load-bearing infrastructure for conference recovery.',
  status: 'archived',
  startedAt: '2026-06-26T16:30:00.000Z', // 09:30 PDT
  seed: 0xa5f00d,
  targetFixes: 200,
  waypoints: [
    { c: [-122.4021, 37.7833] }, // Moscone West
    { c: [-122.4, 37.785] }, // Howard & 3rd
    { c: [-122.3947, 37.7887] }, // Howard & 1st
    { c: [-122.3908, 37.7913] }, // Embarcadero & Howard
    { c: [-122.3905, 37.7925], stayMin: 15 }, // Rincon Park / Cupid's Span
    { c: [-122.3937, 37.7955], stayMin: 45 }, // Ferry Building
    { c: [-122.3982, 37.8003], stayMin: 25 }, // Pier 7
    { c: [-122.3963, 37.792] }, // Market & Beale
    { c: [-122.4022, 37.7887] }, // Market & Montgomery
    { c: [-122.4077, 37.7847] }, // Market & Powell
    { c: [-122.4023, 37.7847] }, // Yerba Buena Gardens
    { c: [-122.4021, 37.7833] }, // back to Moscone
  ],
  events: [
    { frac: 0.05, type: 'photo', text: 'Badge pickup at Moscone — the lanyard line wraps the whole block.' },
    {
      frac: 0.12,
      type: 'note',
      text:
        "Three different people have said 'agentic' unprompted before 10am. " +
        'The drinking game was ruled out for safety reasons.',
    },
    { frac: 0.2, type: 'photo', text: 'Howard Street canyon light. The buildings do the framing for you.' },
    {
      frac: 0.28,
      type: 'audio',
      text: 'Voice memo — sidewalk thoughts on eval harnesses. Mostly wind, some conviction.',
      recording: VOICE_NOTE,
      transcript:
        'Okay, note to self on eval harnesses. Everyone grades the final answer and nobody ' +
        'grades how it got there. That is the whole thought. Also, Howard Street is a wind tunnel.',
    },
    {
      frac: 0.31,
      type: 'photo',
      text: "Cupid's Span — a bow and arrow the size of a building, bridge photobombing behind.",
    },
    {
      frac: 0.42,
      type: 'photo',
      text: '@bot what do you think of this place?',
      reply:
        "That long nave with the repeating arches is the Ferry Building's marketplace hall — an 1898 " +
        'train-shed idea that decided to sell oysters instead. From your last few fixes you came in off ' +
        'the Embarcadero side; the far doors drop you straight back onto the water, which explains the ' +
        'gulls auditing every table.',
    },
    { frac: 0.46, type: 'note', text: 'Ferry Building: paid $9 for a coffee. Zero regrets, would be fleeced again.' },
    { frac: 0.53, type: 'photo', text: 'Pier 7 — wooden deck, old lamps, pelicans running the place.' },
    { frac: 0.62, type: 'note', text: 'Walking Market inbound; every third storefront is a bank or a boba shop.' },
    { frac: 0.72, type: 'photo', text: 'Market Street canyon at golden hour.', local: true },
    { frac: 0.82, type: 'note', text: 'Feet have filed a formal complaint. Overruled.' },
    { frac: 0.9, type: 'photo', text: 'Powell Street detour: one man, forty pigeons, complete authority.' },
    { frac: 0.97, type: 'note', text: 'Yerba Buena grass nap achieved. Ten minutes, life-changing.' },
  ],
}

const LIVE: TripSpec = {
  slug: 'sf-live',
  name: 'SF · Jul 2026',
  summary:
    'Live from the second lap of SoMa: cable cars, keynote bingo, an elevated park on top of a ' +
    'bus station, and a slow walk to the Ferry Building for oysters.',
  status: 'live',
  startedAt: '2026-07-02T15:05:00.000Z', // 08:05 PDT
  seed: 0x11fe5eed,
  targetFixes: 200,
  waypoints: [
    { c: [-122.4083, 37.788] }, // Union Square hotel
    { c: [-122.4056, 37.7857] }, // Market & 4th
    { c: [-122.4004, 37.7867] }, // Mission & 3rd
    { c: [-122.4021, 37.7833], stayMin: 40 }, // Moscone West (keynote)
    { c: [-122.3969, 37.7873] }, // Howard & 2nd
    { c: [-122.3964, 37.7898], stayMin: 20 }, // Salesforce Park
    { c: [-122.3923, 37.793] }, // Embarcadero & Mission
    { c: [-122.3937, 37.7955] }, // Ferry Building
  ],
  events: [
    { frac: 0.04, type: 'note', text: 'Day one of the live rig. If you can read this, the pipeline held.' },
    { frac: 0.1, type: 'photo', text: 'Powell Street cable car turnaround — tourists queue, locals vanish.' },
    { frac: 0.22, type: 'photo', text: 'Mission Street murals holding the line between two parking garages.' },
    { frac: 0.35, type: 'photo', text: 'Moscone West, badge two of the week.' },
    { frac: 0.4, type: 'note', text: "Keynote bingo: 'agents' inside the first ninety seconds. A record." },
    {
      frac: 0.52,
      type: 'audio',
      text: 'Voice memo from Howard Street — half a thought about consumer groups, half a sirens compilation.',
    },
    {
      frac: 0.62,
      type: 'photo',
      text: '@bot what do you think of this place?',
      reply:
        "You're on the elevated park that sits on top of the Salesforce Transit Center — a four-block " +
        'garden floating over a bus terminal. From your track you took the gondola-side stairs; the ' +
        'botanical loop runs the full quarter mile, and the redwood grove at the far end is the ' +
        'quietest spot in SoMa.',
    },
    { frac: 0.7, type: 'note', text: "An elevated park on top of a bus station. SoMa's best-kept non-secret." },
    { frac: 0.8, type: 'photo', text: 'Down the Embarcadero ramp — bridge haze, container ships stacked like Lego.' },
    { frac: 0.9, type: 'note', text: 'Ferry Building for lunch. The oyster line is a committed lifestyle.' },
    { frac: 0.97, type: 'photo', text: 'Bay doors of the marketplace hall, gulls auditing every table.' },
  ],
}

/**
 * A short walk with one video, its file and its poster, left out of
 * `index.json`. web/e2e/media.spec.ts plays the video, and
 * services/publisher/test/schema.test.ts checks the trip against the
 * publisher's schema.
 */
const VIDEO: TripSpec = {
  slug: 'sf-video',
  name: 'SF · Aug 2026',
  summary:
    'An evening walk down the Embarcadero from the Ferry Building to the foot of the Bay Bridge, ' +
    'timed for the bridge lights.',
  status: 'archived',
  startedAt: '2026-08-14T03:15:00.000Z', // 20:15 PDT on August 13
  seed: 0xb41e11,
  targetFixes: 80,
  unlisted: true,
  waypoints: [
    { c: [-122.3937, 37.7955] }, // Ferry Building
    { c: [-122.3923, 37.793] }, // Embarcadero & Mission
    { c: [-122.3905, 37.7925], stayMin: 20 }, // Rincon Park
    { c: [-122.3897, 37.7905] }, // Embarcadero & Folsom
    { c: [-122.388, 37.7885] }, // Embarcadero & Harrison
    { c: [-122.387, 37.787] }, // Pier 28, under the bridge
  ],
  events: [
    { frac: 0.1, type: 'note', text: 'Walking south from the Ferry Building to catch the bridge lights.' },
    {
      frac: 0.45,
      type: 'video',
      text: 'The Bay Bridge lights coming on over Rincon Park.',
      recording: CLIP,
    },
    { frac: 0.9, type: 'note', text: 'Under the deck at Pier 28. The traffic overhead sounds like surf.' },
  ],
}

// ---------------------------------------------------------------------------

/**
 * Draws the photos and copies the recordings that the hand-written
 * `atlas/data.json` names for its strays, picking each recording by kind.
 */
async function writeAtlasFiles(): Promise<void> {
  const dir = join(OUT_DIR, 'atlas')
  const atlas = JSON.parse(readFileSync(join(dir, 'data.json'), 'utf8')) as {
    strays: {
      eventId: string
      asset: string | null
      thumb: string | null
      media?: { kind: Recording['kind']; src: string; durationSec: number }
    }[]
  }
  for (const stray of atlas.strays) {
    const recording = stray.media && (stray.media.kind === 'audio' ? VOICE_NOTE : CLIP)
    if (stray.asset && stray.thumb) {
      const picture = recording?.kind === 'video' ? recording.poster : STREET_CANYON
      await writePicture(dir, { src: stray.asset, thumb: stray.thumb }, picture)
    }
    if (stray.media && recording) {
      if (stray.media.durationSec !== recording.durationSec) {
        throw new Error(
          `atlas stray ${stray.eventId}: durationSec ${stray.media.durationSec} does not match ` +
            `${recording.file} (${recording.durationSec})`,
        )
      }
      copyRecording(dir, stray.media.src, recording)
    }
  }
}

async function main(): Promise<void> {
  const trips = [ARCHIVED, LIVE, VIDEO]
  const index: { path: string; name: string; status: string }[] = []
  const lines: string[] = []

  for (const spec of trips) {
    const { data, live, pictures, recordings, summaryLine } = generateTrip(spec)
    const dir = join(OUT_DIR, spec.slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data.json'), JSON.stringify(data, null, 2) + '\n')
    writeFileSync(join(dir, 'live.json'), JSON.stringify(live, null, 2) + '\n')
    for (const { asset, picture } of pictures) await writePicture(dir, asset, picture)
    for (const { src, recording } of recordings) copyRecording(dir, src, recording)
    if (!spec.unlisted) index.push({ path: `fixtures/${spec.slug}`, name: spec.name, status: spec.status })
    lines.push(summaryLine)
  }

  writeFileSync(join(OUT_DIR, 'index.json'), JSON.stringify({ trips: index }, null, 2) + '\n')
  await writeAtlasFiles()

  console.log(`fixtures → ${OUT_DIR}`)
  for (const l of lines) console.log(`  ${l}`)
}

await main()
