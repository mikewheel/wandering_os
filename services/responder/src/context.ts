/**
 * Context assembly (PRD §8.1 step 1): trip header + last 20 trip events
 * compact-rendered one per line + the asking event last. Pure — the graph
 * reads that feed it live in trip.ts.
 */

export interface ContextTrip {
  name?: string
  startedAt?: string
  endedAt?: string
  status?: string
  summary?: string
  /** trip-level tz offset (minutes) — fallback when an event has none */
  tz?: number | null
}

export interface ContextEvent {
  type: string
  /** capture time, epoch ms (graph `t` / Date.parse(createdAt)) */
  t: number
  tzOffsetMin?: number | null
  text?: string | null
  lat?: number | null
  lon?: number | null
}

/** ≈ 4k tokens at ~4 chars/token — the §8.2 context cap, enforced by hard trim. */
export const MAX_CONTEXT_CHARS = 16_000
const RECENT_TEXT_CHARS = 80
const ASKING_TEXT_CHARS = 1_000

export const truncate = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

/** `HH:MM` local wall-clock for an epoch-ms instant at the given offset. */
export const localHhmm = (t: number, offsetMin: number): string =>
  new Date(t + offsetMin * 60_000).toISOString().slice(11, 16)

/** `YYYY-MM-DD` local date for an epoch-ms instant at the given offset. */
export const localDate = (t: number, offsetMin: number): string =>
  new Date(t + offsetMin * 60_000).toISOString().slice(0, 10)

/** One compact line: `[13:26 photo] "Tiny shop with a long line…" @ 37.762,-122.435` */
export function renderEventLine(
  event: ContextEvent,
  fallbackTz: number | null | undefined,
  textCap: number = RECENT_TEXT_CHARS,
): string {
  const offset = event.tzOffsetMin ?? fallbackTz ?? 0
  let line = `[${localHhmm(event.t, offset)} ${event.type}]`
  if (event.text) line += ` "${truncate(event.text, textCap)}"`
  if (typeof event.lat === 'number' && typeof event.lon === 'number') {
    line += ` @ ${event.lat.toFixed(3)},${event.lon.toFixed(3)}`
  }
  return line
}

/**
 * The full prompt context. Hard-trims to `maxChars` by dropping the *oldest*
 * recent lines first; the header and the asking event always survive.
 */
export function renderContext(
  trip: ContextTrip | null,
  recentAscending: ContextEvent[],
  asking: ContextEvent,
  maxChars: number = MAX_CONTEXT_CHARS,
): string {
  const tz = trip?.tz ?? asking.tzOffsetMin ?? null

  const header: string[] = []
  if (trip) {
    let line = `Trip: ${trip.name ?? 'unnamed'} (${trip.status ?? 'unknown'})`
    if (trip.startedAt) line += ` — started ${trip.startedAt.slice(0, 10)}`
    if (trip.endedAt) line += `, ended ${trip.endedAt.slice(0, 10)}`
    header.push(line)
    if (trip.summary) header.push(`Summary: ${truncate(trip.summary, 300)}`)
  } else {
    header.push('No trip context — this capture is untripped.')
  }

  const recentLines = recentAscending.map((event) => renderEventLine(event, tz))
  const askingBlock = [
    'Latest message from Mike:',
    renderEventLine(asking, tz, ASKING_TEXT_CHARS),
  ]

  const assemble = (lines: string[]): string =>
    [
      ...header,
      '',
      'Recent captures (oldest first):',
      ...(lines.length > 0 ? lines : ['(none yet)']),
      '',
      ...askingBlock,
    ].join('\n')

  let kept = recentLines
  let rendered = assemble(kept)
  while (rendered.length > maxChars && kept.length > 0) {
    kept = kept.slice(1) // oldest line goes first
    rendered = assemble(kept)
  }
  // Belt and suspenders: even a pathological single line never busts the cap.
  return rendered.length > maxChars ? rendered.slice(0, maxChars) : rendered
}
