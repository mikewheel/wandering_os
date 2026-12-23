import { geoOf, isImported, questionOf, stayEndOf, type CanonicalType, type Envelope } from '@wos/shared'

/** Edits and deletes change other nodes and never become one. */
type NodeType = Exclude<CanonicalType, 'event_edit' | 'event_delete' | 'trip_delete'>

/** Modality labels (PRD §3.3). Video/Llm extend the table for the shipped app's extra types. */
const MODALITY: Record<NodeType, string> = {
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
 * `:Derived` for system-generated events (Flink stays, WB-9 chapters),
 * `:Synthetic` for non-real events (the post-deploy smoke's `meta.smoke:true`).
 * A label (not a property) so every friend-facing query can exclude it with
 * `AND NOT e:Synthetic` in the openCypher common subset (aura + neptune).
 */
export function labelsFor(env: Envelope): string[] {
  const labels = ['Event', MODALITY[env.type as NodeType]]
  if (geoOf(env) !== null) labels.push('Geo')
  if (isImported(env)) labels.push('Imported')
  if (env.type === 'stay' || env.meta.chapter === true) labels.push('Derived')
  if (env.meta.smoke === true) labels.push('Synthetic')
  return labels
}

export const labelForType = (type: CanonicalType): string => MODALITY[type as NodeType]

export type NodeProps = Record<string, string | number>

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
  if (env.text !== null && env.text !== '') props.text = env.text
  if (env.streamSessionId !== null) props.streamSessionId = env.streamSessionId
  // The day of an event that is moved later depends on its own offset.
  if (typeof env.tzOffsetMin === 'number') props.tzOffsetMin = env.tzOffsetMin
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
  // A stay's exact end. `durationMin` is rounded to the minute, which is too
  // coarse to tell whether a deleted fix lies inside the stay.
  const endT = env.type === 'stay' ? stayEndOf(env) : undefined
  if (endT !== undefined) props.endT = endT
  // Workouts carry their activity kind; health metrics (heart rate, kcal…)
  // stay in meta and never become node properties (§6.1 allowlist).
  if (typeof env.meta.activityType === 'string') props.activityType = env.meta.activityType
  // A bot reply names its question, so that a delete of the question finds the
  // reply when no REPLIES_TO edge links them (revise.ts).
  const replyTo = questionOf(env.type, env.meta.replyTo)
  if (replyTo !== undefined) props.replyTo = replyTo
  // Interview replies carry the gap they asked about (§8.1) so repeat
  // invocations can discover already-asked gaps from Reply nodes.
  if (typeof env.meta.gapStart === 'string') props.gapStart = env.meta.gapStart
  if (typeof env.meta.gapEnd === 'string') props.gapEnd = env.meta.gapEnd
  // Voice notes and videos carry the app's transcript of their sound; the
  // caption stays in `text` (§9.2).
  const transcript = env.meta.transcript
  if (
    (env.type === 'audio' || env.type === 'video') &&
    typeof transcript === 'string' &&
    transcript !== ''
  ) {
    props.transcript = transcript
  }
  return props
}
