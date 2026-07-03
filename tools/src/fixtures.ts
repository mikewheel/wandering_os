/**
 * tools/src/fixtures.ts — deterministic fixture trips for the web viewer (PRD §9).
 *
 * Emits `web/public/fixtures/{sf-archived,sf-live}/{data.json,live.json}` plus a
 * README and an index.json, in the exact publisher output shape of PRD §9.2/§9.3,
 * so the frontend builds and tests fully offline.
 *
 * Run:  npx tsx tools/src/fixtures.ts
 *
 * Output is byte-identical on every run: seeded PRNG (mulberry32), fixed base
 * dates, deterministic ids via sha256-derived UUIDs from @wos/shared.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { haversineMeters, uuidFromSha256 } from '@wos/shared'

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'public', 'fixtures')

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
  type: 'photo' | 'note' | 'audio'
  text: string
  /** This event is an `@bot` ask; `reply` is the bot_reply that follows it. */
  reply?: string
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
}

interface PublishedEvent {
  id: string
  type: string
  t: string
  text: string | null
  coords: LonLat | null
  asset: { src: string; thumb: string; w: number; h: number } | null
  replyTo: string | null
}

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

/** Photo assets are picsum.photos URLs — seeded, so reruns emit identical URLs. */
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

function generateTrip(spec: TripSpec): { data: unknown; live: unknown; summaryLine: string } {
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
  spec.events.forEach((es, i) => {
    const fx = fixAt(es.frac)
    const t = fx.t + 30_000
    const id = idOf(`ev${i}:${es.type}`)
    events.push({
      id,
      type: es.type,
      t: iso(t),
      text: es.text,
      coords: fx.c,
      asset: es.type === 'photo' ? photoAsset(spec.slug, photoN++) : null,
      replyTo: null,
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
  return { data, live, summaryLine }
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
    { frac: 0.72, type: 'photo', text: 'Market Street canyon at golden hour.' },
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

// ---------------------------------------------------------------------------

const README = `# Viewer fixtures

Deterministic fake trips for the web viewer (PRD §9) so it builds and tests
fully offline. Generated by \`npx tsx tools/src/fixtures.ts\` — reruns are
byte-identical (seeded PRNG, fixed base dates). Do not edit by hand.

- \`sf-archived/\` — a finished single-day SF walk (Moscone → Embarcadero →
  Ferry Building → Pier 7 → back). \`live.json.status = "archived"\`: no polling,
  pure time-travel.
- \`sf-live/\` — a trip mid-flight (no \`trip_end\`, \`endedAt: null\`,
  \`live.json.status = "live"\`). Its \`lastEventAt\` is a fixed past instant, so
  the staleness banner ("Last heard from Mike …") always renders — useful for
  tests, honest about being a fixture.
- \`index.json\` — the trip list the viewer's switcher reads.

Each trip: \`data.json\` (trip meta + route LineString + stays + content events,
PRD §9.2) and \`live.json\` (\`{status, lastEventAt, headEventId, stats}\`,
PRD §9.3). Photo assets are seeded picsum.photos URLs (network needed to see
pixels; everything else works offline).

Select a trip in the viewer with \`?trip=fixtures/sf-live\`.
`

function main(): void {
  const trips = [ARCHIVED, LIVE]
  const index: { path: string; name: string; status: string }[] = []
  const lines: string[] = []

  for (const spec of trips) {
    const { data, live, summaryLine } = generateTrip(spec)
    const dir = join(OUT_DIR, spec.slug)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'data.json'), JSON.stringify(data, null, 2) + '\n')
    writeFileSync(join(dir, 'live.json'), JSON.stringify(live, null, 2) + '\n')
    index.push({ path: `fixtures/${spec.slug}`, name: spec.name, status: spec.status })
    lines.push(summaryLine)
  }

  writeFileSync(join(OUT_DIR, 'index.json'), JSON.stringify({ trips: index }, null, 2) + '\n')
  writeFileSync(join(OUT_DIR, 'README.md'), README)

  console.log(`fixtures → ${OUT_DIR}`)
  for (const l of lines) console.log(`  ${l}`)
}

main()
