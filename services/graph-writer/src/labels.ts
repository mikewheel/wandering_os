import { geoOf, isTestEvent, type CanonicalType, type Envelope } from '@wos/shared'

/** Modality labels (PRD §3.3). Video/Llm extend the table for the shipped app's extra types. */
const MODALITY: Record<CanonicalType, string> = {
  note: 'Note',
  location: 'Location',
  location_stream: 'Location',
  photo: 'Photo',
  video: 'Video',
  audio: 'Audio',
  sensor_snapshot: 'Sensor',
  bluetooth: 'Bluetooth',
  llm_exchange: 'Llm',
  trip_start: 'Marker',
  trip_end: 'Marker',
  trip_summary: 'Marker',
  trip_pause: 'Marker',
  trip_resume: 'Marker',
  workout: 'Workout',
  bot_reply: 'Reply',
  stay: 'Stay',
}

/**
 * `:Event` + modality + cross-cutting labels (§3.3): `:Geo` when the node
 * carries its own coordinates, `:Imported` for retro/backdated provenance,
 * `:Derived` for system-generated events (Flink stays, WB-9 chapters).
 */
export function labelsFor(env: Envelope): string[] {
  const labels = ['Event', MODALITY[env.type]]
  if (geoOf(env) !== null) labels.push('Geo')
  if (env.meta.importedAt !== undefined || env.meta.recalledAt !== undefined) {
    labels.push('Imported')
  }
  if (env.type === 'stay' || env.meta.chapter === true) labels.push('Derived')
  return labels
}

export type NodeProps = Record<string, string | number | boolean>

/**
 * Node properties (§6.1): identity, ordering (`t` = epoch ms for dialect-safe
 * math, `seq` for ties), content, and coordinates. Device metadata never
 * enters the graph (§6.1) — it can't leak through MCP or the blog.
 */
export function nodePropsFor(env: Envelope): NodeProps {
  const props: NodeProps = {
    eventId: env.eventId,
    type: env.type,
    createdAt: env.createdAt,
    t: Date.parse(env.createdAt),
  }
  if (env.seq !== undefined) props.seq = env.seq
  if (env.text !== null) props.text = env.text
  if (env.streamSessionId !== null) props.streamSessionId = env.streamSessionId
  const geo = geoOf(env)
  if (geo) {
    props.lat = geo.lat
    props.lon = geo.lon
    if (geo.alt !== undefined) props.alt = geo.alt
    if (geo.hAcc !== undefined) props.hAcc = geo.hAcc
  }
  if (typeof env.meta.s3Key === 'string') props.s3Key = env.meta.s3Key
  if (typeof env.meta.mime === 'string') props.mime = env.meta.mime
  if (typeof env.meta.durationMin === 'number') props.durationMin = env.meta.durationMin
  // Workouts carry their activity kind; health metrics (heart rate, kcal…)
  // stay in meta and never become node properties (§6.1 allowlist).
  if (typeof env.meta.activityType === 'string') props.activityType = env.meta.activityType
  // Interview replies carry the gap they asked about (§8.1) so repeat
  // invocations can discover already-asked gaps from Reply nodes.
  if (typeof env.meta.gapStart === 'string') props.gapStart = env.meta.gapStart
  if (typeof env.meta.gapEnd === 'string') props.gapEnd = env.meta.gapEnd
  // Internal CI/deploy smoke + integration-test artifacts (meta.smoke/meta.test)
  // graph exactly like any other event, but carry `test: true` so every
  // friend-facing read/publish layer can withhold them (§9.2/§7.3). Direct
  // get_event by id still returns them — the post-deploy smoke asserts on it.
  if (isTestEvent(env)) props.test = true
  return props
}
