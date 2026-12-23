/**
 * What the public sees of single events. A stray is an event outside every
 * trip whose type is published and that is no smoke-test event. The publisher
 * puts the strays on the homepage, and the MCP server shows the same ones to
 * friends and anonymous callers, each with an excerpt of its text.
 */

/**
 * Content-event types that publish (PRD §9.2): note, photo, audio, video,
 * workout, bot_reply and the trip markers, pause and resume included.
 * Location fixes, sensor readings, Bluetooth and `llm_exchange` stay off the
 * pages (docs/DATA_MODEL.md). A voice note or video publishes with a cleaned
 * copy of its file (publisher/src/media.ts). Adding a type here exposes it on
 * every published trip at its next publish and among the strays, so an
 * addition is a privacy decision.
 */
export const PUBLISHED_EVENT_TYPES = [
  'note',
  'photo',
  'audio',
  'video',
  'workout',
  'bot_reply',
  'trip_start',
  'trip_end',
  'trip_summary',
  'trip_pause',
  'trip_resume',
] as const
export type PublishedEventType = (typeof PUBLISHED_EVENT_TYPES)[number]

const PUBLISHED: ReadonlySet<unknown> = new Set(PUBLISHED_EVENT_TYPES)

/** Whether events of this type are public. */
export const isPublishedType = (type: unknown): type is PublishedEventType => PUBLISHED.has(type)

/**
 * The most characters of a stray's text that the public sees. The website has
 * a copy, web/src/lib/strayChanges.ts, whose test compares it with this one.
 */
export const STRAY_TEXT_MAX = 200

/** A stray's text as the public sees it. */
export const strayExcerpt = (text: string | null): string | null =>
  text === null ? null : text.slice(0, STRAY_TEXT_MAX)
