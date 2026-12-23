import {
  botReplyIdFor,
  geoOf,
  zoneVerdict,
  type DeletionCheck,
  type Envelope,
  type PrivacyZone,
  type RunFn,
} from '@wos/shared'
import { renderContext, type ContextEvent } from './context.js'
import { findGaps, interviewQuestion, pickGap, type AskedGap, type Gap } from './gaps.js'
import type { ReplyImage } from './images.js'
import type { ReplyProvider } from './provider.js'
import { parseTrigger } from './trigger.js'
import {
  fetchGraphAskedGaps,
  fetchRecentEvents,
  fetchTripEvents,
  fetchTripHeader,
} from './trip.js'

/** Starter system prompt, verbatim from PRD §8.1 step 4. */
export const SYSTEM_PROMPT =
  "You are the traveling companion riding along in Mike's field-logging app. " +
  'You see his recent trail of captures. Reply to his latest message in 2–5 sentences: ' +
  'concrete, curious, grounded ONLY in the provided events and image. ' +
  'Never invent facts about the location. No headers, no bullets. ' +
  'Never repeat raw GPS coordinates in your reply.'

function scrubContextCoords(event: ContextEvent, zones: PrivacyZone[]): ContextEvent {
  if (typeof event.lat !== 'number' || typeof event.lon !== 'number') return event
  const verdict = zoneVerdict(event.lat, event.lon, zones)
  if (verdict.kind === 'drop') return { ...event, lat: null, lon: null }
  if (verdict.kind === 'mask') return { ...event, lat: verdict.lat, lon: verdict.lon }
  return event
}

const NO_TRIP_TEXT =
  'I can only interview you about a trip, and this message is untripped — start a trip and ask again.'
const NO_GAPS_TEXT =
  "I looked for holes in the trail and found no unasked gaps — the record looks continuous. Nothing to interview you about right now."
const CAPPED_TEXT =
  "I've reached my reply limit for today, so I won't answer again until midnight UTC. Your captures are still being saved."

export type RespondOutcome =
  | 'replied'
  | 'interviewed'
  | 'no_gaps'
  | 'capped'
  | 'skipped_bot_reply'
  | 'skipped_not_trigger'
  | 'skipped_deleted'

export interface ResponderPorts {
  /** GraphClient.read — read-only trip context (PRD §8.1 step 1) */
  graphRead: RunFn
  provider: ReplyProvider
  fetchImage(s3Key: string): Promise<ReplyImage>
  /** a job can wait hours for its turn, and its question can be deleted meanwhile */
  isDeleted: DeletionCheck
  /** true = a slot was reserved; false = the §8.2 daily cap is exhausted */
  reserveDailySlot(day: string): Promise<boolean>
  /** true = this question gets the day's one notice that the cap is reached */
  claimCapNotice(day: string, eventId: string): Promise<boolean>
  /** asked gaps recovered from the responder's own inbox writes (see trip.ts note) */
  listInboxAskedGaps(tripId: string): Promise<AskedGap[]>
  /** privacy zones (server copy) — in-zone coordinates never reach the model */
  loadZones(): Promise<PrivacyZone[]>
  /** POST /v1/produce + inbox item (PRD §8.1 step 5) */
  emitReply(reply: Envelope): Promise<void>
  now?(): Date
}

/** Attach the attachment only when it is plausibly an image the model can see. */
export function shouldAttachImage(env: Envelope): string | undefined {
  const s3Key = env.meta.s3Key
  if (typeof s3Key !== 'string' || s3Key.length === 0) return undefined
  const mime = env.meta.mime
  if (typeof mime === 'string') return /^image\//i.test(mime) ? s3Key : undefined
  return env.type === 'photo' ? s3Key : undefined
}

/**
 * The reply envelope. Its eventId is derived from the asking eventId
 * (`botReplyIdFor`), so a crash-retry of the same job converges at the produce
 * ledger (duplicate:true) instead of double-posting, and a delete of the
 * question finds the reply in the graph.
 */
const replyEnvelopeFor = (asking: Envelope, text: string, now: Date, gap?: Gap): Envelope => ({
  schema: 1,
  eventId: botReplyIdFor(asking.eventId),
  type: 'bot_reply',
  createdAt: now.toISOString(),
  tzOffsetMin: asking.tzOffsetMin,
  tripId: asking.tripId,
  streamSessionId: null,
  text,
  meta: {
    replyTo: asking.eventId,
    ...(gap ? { gapStart: gap.gapStart, gapEnd: gap.gapEnd } : {}),
  },
})

const contextEventOf = (asking: Envelope): ContextEvent => {
  const geo = geoOf(asking)
  return {
    type: asking.type,
    t: Date.parse(asking.createdAt),
    tzOffsetMin: asking.tzOffsetMin,
    text: asking.text,
    lat: geo?.lat ?? null,
    lon: geo?.lon ?? null,
  }
}

/** One bot job (PRD §8): guards → context → model or gap-finder → emit. */
export async function respond(asking: Envelope, ports: ResponderPorts): Promise<RespondOutcome> {
  // §8.2 defense in depth: replies never cascade, even if a bad job lands on
  // the topic. Checked before the cap so loops can't drain the day's budget.
  if (asking.type === 'bot_reply') return 'skipped_bot_reply'
  const trigger = parseTrigger(asking.text)
  if (!trigger) return 'skipped_not_trigger'
  if (await ports.isDeleted(asking.tripId, asking.eventId)) return 'skipped_deleted'

  const now = (ports.now ?? (() => new Date()))()
  const day = now.toISOString().slice(0, 10)
  if (!(await ports.reserveDailySlot(day))) {
    if (await ports.claimCapNotice(day, asking.eventId)) {
      await ports.emitReply(replyEnvelopeFor(asking, CAPPED_TEXT, now))
    }
    return 'capped'
  }

  const tripId = asking.tripId
  const trip = tripId ? await fetchTripHeader(ports.graphRead, tripId) : null

  if (trigger.mode === 'interview') {
    if (!tripId) {
      await ports.emitReply(replyEnvelopeFor(asking, NO_TRIP_TEXT, now))
      return 'no_gaps'
    }
    const events = await fetchTripEvents(ports.graphRead, tripId)
    const asked = [
      ...(await fetchGraphAskedGaps(ports.graphRead, tripId)),
      ...(await ports.listInboxAskedGaps(tripId)),
    ]
    const gap = pickGap(findGaps(events), asked)
    if (!gap) {
      await ports.emitReply(replyEnvelopeFor(asking, NO_GAPS_TEXT, now))
      return 'no_gaps'
    }
    const question = interviewQuestion(gap, asking.tzOffsetMin ?? trip?.tz ?? null)
    await ports.emitReply(replyEnvelopeFor(asking, question, now, gap))
    return 'interviewed'
  }

  const recent = tripId ? await fetchRecentEvents(ports.graphRead, tripId, asking.eventId) : []
  // §7.3 applies to the model too: in-zone coordinates are omitted from the
  // prompt so the reply text (published + MCP-visible) can never echo them.
  const zones = await ports.loadZones()
  const scrubbedRecent = recent.map((event) => scrubContextCoords(event, zones))
  const context = renderContext(trip, scrubbedRecent, scrubContextCoords(contextEventOf(asking), zones))
  const s3Key = shouldAttachImage(asking)
  const image = s3Key ? await ports.fetchImage(s3Key) : undefined
  const text = await ports.provider.reply({ system: SYSTEM_PROMPT, context, image })
  await ports.emitReply(replyEnvelopeFor(asking, text, now))
  return 'replied'
}
