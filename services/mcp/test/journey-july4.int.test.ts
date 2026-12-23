import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mockClient } from 'aws-sdk-client-mock'
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3'
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  DeleteCommand,
} from '@aws-sdk/lib-dynamodb'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  hashToken,
  pointInZone,
  zoneSchema,
  type Envelope,
  type PrivacyZone,
  type TokenEntry,
} from '@wos/shared'
import { writeEnvelope } from '@wos/graph-writer/src/writer.js'
import { dockerUp, startHarness, type Harness } from '@wos/graph-writer/test/harness.js'
import { createProduceHandler, type ProduceDeps } from '../../api/src/produce.js'
import { apiEvent, fixturesDir, multipartBody, parseBody, type Part } from '../../api/test/helpers.js'
import { createGraphTripSource } from '../../publisher/src/source.js'
import { dataJsonSchema, liveJsonSchema } from '../../publisher/src/schema.js'
import { publishTrip } from '../../publisher/src/core.js'
import { memoryWebWriter } from '../../publisher/test/helpers.js'
import { hiddenTripsFor } from '../src/hiddenTrips.js'
import { createWosMcpServer } from '../src/server.js'
import { ledgerOf, noDeletes } from './ledger.js'

/**
 * July 4th end-to-end journey (the route, verbatim from the field plan):
 * land at Logan → last Blue Line home to the West End (polygon geofence, all
 * events mask to the North Station commuter platform) → overnight notes + an
 * on-device LLM exchange about the SF week → dawn walk down Atlantic Ave →
 * diner photo by South Station → bus to Woods Hole (window photo uploaded
 * late → splice) → inner-harbor photo loop → @bot coffee stop at Pie In The
 * Sky → pause → Shining Sea bike path → Goodwill Park swim → library book
 * fair → parents' place in West Falmouth (drop-zone polygon: the gap is the
 * feature) → friends on the bike path → Falmouth Heights fireworks (original
 * photo blows the 4 MB cap) → last call at Grumpy's → couch → trip_end.
 *
 * The chain under test is the real one: multipart POST /v1/produce (mocked
 * AWS, real parsing/idempotency/legacy synthesis) → captured Kafka envelopes
 * → graph-writer writeEnvelope (real Neo4j) → MCP tools + publisher outputs,
 * with the new polygon+maskTo zones enforced at every exit.
 */

const TRIP = `test-july4-${randomUUID()}`
const jid = (n: number): string => `0197f4a1-0000-4000-8000-${String(n).padStart(12, '0')}`
/** Local Eastern (EDT, UTC-4) wall-clock → ISO UTC. */
const et = (local: string): string => new Date(`${local}:00-04:00`).toISOString()
const TZ = -240

// ---------------------------------------------------------------------------
// Zones — the new-feature geofences
// ---------------------------------------------------------------------------

const westEndFixture = JSON.parse(
  readFileSync(join(fixturesDir, 'zone-west-end.json'), 'utf8'),
) as { zone: unknown }
/** West End polygon, masks to the North Station commuter rail platform. */
const WEST_END: PrivacyZone = zoneSchema.parse(westEndFixture.zone)
const NORTH_STATION = { lat: WEST_END.maskTo!.lat, lon: WEST_END.maskTo!.lon }

/** Parents' neighborhood: whole-village polygon, classic drop semantics. */
const WEST_FALMOUTH: PrivacyZone = zoneSchema.parse({
  id: 'z-west-falmouth',
  name: 'West Falmouth (parents)',
  kind: 'home',
  center: { lat: 41.6055, lon: -70.638 },
  radiusM: 1200,
  polygon: [
    [-70.648, 41.598],
    [-70.648, 41.613],
    [-70.628, 41.613],
    [-70.628, 41.598],
  ],
})
const ZONES = [WEST_END, WEST_FALMOUTH]

// ---------------------------------------------------------------------------
// Waypoints
// ---------------------------------------------------------------------------

const LOGAN_C = { lat: 42.3662, lon: -71.0172 }
const LOGAN_WALK = { lat: 42.369, lon: -71.021 }
const AIRPORT_T = { lat: 42.3742, lon: -71.0302 }
const AQUARIUM = { lat: 42.3597, lon: -71.0518 }
const GOV_CENTER = { lat: 42.3597, lon: -71.0593 }
const HOME_APPROACH = { lat: 42.3655, lon: -71.0625 } // inside the West End ring
const HOME = { lat: 42.36525, lon: -71.0648 } // inside the West End ring
const ATLANTIC = [
  { lat: 42.3634, lon: -71.0524 },
  { lat: 42.3585, lon: -71.0511 },
  { lat: 42.3547, lon: -71.0523 },
]
const SOUTH_STATION = { lat: 42.3519, lon: -71.0552 }
const DINER = { lat: 42.3508, lon: -71.0573 }
const BRAINTREE = { lat: 42.2529, lon: -71.0023 }
const BOURNE = { lat: 41.7454, lon: -70.5929 }
const BOURNE_PHOTO = { lat: 41.7448, lon: -70.592 }
const RT28 = { lat: 41.6362, lon: -70.6178 }
const FALMOUTH_STOP = { lat: 41.576, lon: -70.6252 }
const WH_ROAD = { lat: 41.5305, lon: -70.665 }
const FERRY_DOCKS = { lat: 41.5235, lon: -70.671 }
const MBL = { lat: 41.5248, lon: -70.673 }
const DOCK_BOATS = { lat: 41.524, lon: -70.6718 }
const BELL_TOWER = { lat: 41.5265, lon: -70.669 }
const BALLFIELD = { lat: 41.5262, lon: -70.6659 }
const PIE_SKY = { lat: 41.5245, lon: -70.6693 }
const BIKE = [
  { lat: 41.5304, lon: -70.6685 },
  { lat: 41.5389, lon: -70.664 },
  { lat: 41.548, lon: -70.6598 },
  { lat: 41.5546, lon: -70.656 },
  { lat: 41.56, lon: -70.63 },
]
const GOODWILL = { lat: 41.5646, lon: -70.6207 }
const LIBRARY_WALK = { lat: 41.558, lon: -70.618 }
const LIBRARY = { lat: 41.5539, lon: -70.6146 }
const TO_WF = [
  { lat: 41.57, lon: -70.629 },
  { lat: 41.59, lon: -70.635 },
]
const WF_APPROACH = { lat: 41.601, lon: -70.641 } // inside West Falmouth → dropped
const WF_HOUSE = { lat: 41.6055, lon: -70.6385 } // inside West Falmouth → dropped
const WF_EXIT = { lat: 41.598, lon: -70.642 } // just outside (lat < 41.598 is out; boundary is in)
const FRIENDS = { lat: 41.59, lon: -70.6455 }
const TO_HEIGHTS = [
  { lat: 41.576, lon: -70.625 },
  { lat: 41.562, lon: -70.602 },
  { lat: 41.556, lon: -70.595 },
  { lat: 41.551, lon: -70.594 },
]
const HEIGHTS = { lat: 41.5468, lon: -70.5972 }
const TO_MAIN = [
  { lat: 41.55, lon: -70.6 },
  { lat: 41.553, lon: -70.608 },
  { lat: 41.5556, lon: -70.614 },
]
const GRUMPYS = { lat: 41.557, lon: -70.616 }
const BACK_HOME = [
  { lat: 41.564, lon: -70.63 },
  { lat: 41.586, lon: -70.642 },
]

// ---------------------------------------------------------------------------
// The event script, in capture order
// ---------------------------------------------------------------------------

type CanonicalEvent = {
  schema: 1
  eventId: string
  type: string
  createdAt: string
  tzOffsetMin: number
  tripId: string
  streamSessionId: string | null
  text: string | null
  meta: Record<string, unknown>
}

const ev = (
  n: number,
  type: string,
  local: string,
  extra: { text?: string; meta?: Record<string, unknown>; stream?: string } = {},
): CanonicalEvent => ({
  schema: 1,
  eventId: jid(n),
  type,
  createdAt: et(local),
  tzOffsetMin: TZ,
  tripId: TRIP,
  streamSessionId: extra.stream ?? null,
  text: extra.text ?? null,
  meta: extra.meta ?? {},
})

const fix = (n: number, local: string, p: { lat: number; lon: number }, stream: string) =>
  ev(n, 'location_stream', local, { meta: { ...p, hAcc: 6 }, stream })

const E = {
  tripStart: ev(1, 'trip_start', '2026-07-03T21:38', {
    text: 'July 4th — home & the Cape',
  }),
  landed: ev(2, 'note', '2026-07-03T21:41', {
    text: 'Landed BOS — B6 618 from SFO, deplaned Terminal C, gate C19',
    meta: { flight: 'B6 618', terminal: 'C' },
  }),
  loganFix: ev(3, 'location', '2026-07-03T21:44', { meta: { ...LOGAN_C, hAcc: 12 } }),
  s1a: fix(4, '2026-07-03T21:56', LOGAN_WALK, 's1'),
  s1b: fix(5, '2026-07-03T22:07', AIRPORT_T, 's1'),
  bagNote: ev(6, 'note', '2026-07-03T22:09', {
    text: 'bag off the belt — catching the last Blue Line home',
  }),
  s1c: fix(7, '2026-07-03T22:18', AQUARIUM, 's1'),
  s1d: fix(8, '2026-07-03T22:22', GOV_CENTER, 's1'),
  s1e: fix(9, '2026-07-03T22:26', HOME_APPROACH, 's1'), // zone: masked
  s1f: fix(10, '2026-07-03T22:29', HOME, 's1'), // zone: masked
  showerNote: ev(11, 'note', '2026-07-03T22:40', {
    text: 'unpacked, shower, decompressing',
  }), // no coords → AT-anchors to the 22:29 home fix → masked coords
  laundryNote: ev(12, 'note', '2026-07-03T23:08', {
    text: 'laundry attempt: the machine ate two quarters, clothes held hostage',
    meta: { ...HOME }, // own coords → :Geo in the TRACK → masked
  }),
  // legacy v0.1.0 llm exchange posts separately (raw wire shape) — see below
  chargeSnapshot: ev(13, 'sensor_snapshot', '2026-07-03T23:58', {
    meta: { batteryLevel: 0.97, batteryState: 'charging', thermalState: 'nominal' },
  }),

  dawnNote: ev(14, 'note', '2026-07-04T05:12', {
    text: 'up with the gulls — walking Atlantic Ave to South Station',
  }),
  s2a: fix(15, '2026-07-04T05:14', HOME, 's2'), // masked
  s2b: fix(16, '2026-07-04T05:20', HOME_APPROACH, 's2'), // masked
  s2c: fix(17, '2026-07-04T05:26', ATLANTIC[0]!, 's2'),
  s2d: fix(18, '2026-07-04T05:34', ATLANTIC[1]!, 's2'),
  s2e: fix(19, '2026-07-04T05:42', ATLANTIC[2]!, 's2'),
  s2f: fix(20, '2026-07-04T05:50', SOUTH_STATION, 's2'),
  dinerPhoto: ev(21, 'photo', '2026-07-04T05:58', {
    text: 'South Street Diner across the street — neon still on at sunrise',
    meta: { ...DINER, width: 2048, height: 1536 },
  }),
  busNote: ev(22, 'note', '2026-07-04T06:12', {
    text: 'Peter Pan to Woods Hole, window seat, cold brew in hand',
  }),
  s3a: fix(23, '2026-07-04T06:35', BRAINTREE, 's3'),
  s3b: fix(24, '2026-07-04T07:05', BOURNE, 's3'),
  s3c: fix(25, '2026-07-04T07:25', RT28, 's3'),
  s3d: fix(26, '2026-07-04T07:40', FALMOUTH_STOP, 's3'),
  s3e: fix(27, '2026-07-04T07:55', WH_ROAD, 's3'),
  s3f: fix(28, '2026-07-04T08:00', FERRY_DOCKS, 's3'),
  // captured on the bus, uploaded ~11:10 when signal returned → splice path
  bournePhotoLate: ev(29, 'photo', '2026-07-04T07:20', {
    text: 'the canal from the Bourne Bridge',
    meta: { ...BOURNE_PHOTO, width: 2048, height: 1536 },
  }),
  busThoughtsLate: ev(30, 'note', '2026-07-04T07:30', {
    text: 'kettle ponds flicking past; the SF week already feels like a year ago',
  }),
  docksNote: ev(31, 'note', '2026-07-04T08:02', {
    text: 'ferry docks — Island Queen loading up',
  }),
  mblPhoto: ev(32, 'photo', '2026-07-04T08:08', {
    text: 'MBL lab buildings, brick and salt air',
    meta: { ...MBL, width: 2048, height: 1536 },
  }),
  boatsPhoto: ev(33, 'photo', '2026-07-04T08:15', {
    text: 'workboats at the dock',
    meta: { ...DOCK_BOATS, width: 2048, height: 1536 },
  }),
  bellPhoto: ev(34, 'photo', '2026-07-04T08:24', {
    text: 'the bell tower through the trees',
    meta: { ...BELL_TOWER, width: 1536, height: 2048 },
  }),
  ballfieldPhoto: ev(35, 'photo', '2026-07-04T08:31', {
    text: 'ballfield by the harbor, flags out for the 4th',
    meta: { ...BALLFIELD, width: 2048, height: 1536 },
  }),
  pieSkyPhoto: ev(36, 'photo', '2026-07-04T08:45', {
    text: '@bot rate this coffee line — Pie In The Sky, first coffee of the 4th',
    meta: { ...PIE_SKY, width: 2048, height: 1536 },
  }),
  // the coffee stop, told twice (S6): button-pressed pause/resume markers
  // bracket the deliberate stillness, and the Flink-derived dwell stands in
  pausePieSky: ev(78, 'trip_pause', '2026-07-04T08:48'),
  pieSkyStay: ev(37, 'stay', '2026-07-04T08:50', {
    meta: { ...PIE_SKY, durationMin: 35 },
  }),
  resumePieSky: ev(79, 'trip_resume', '2026-07-04T09:24'),
  s4a: fix(38, '2026-07-04T09:25', BIKE[0]!, 's4'),
  s4b: fix(39, '2026-07-04T09:40', BIKE[1]!, 's4'),
  // Apple-Watch-shaped capture on the bike path (S9): coordinates make it
  // :Geo; the health payload stays in meta and must never reach any surface
  bikeWorkout: ev(80, 'workout', '2026-07-04T09:50', {
    text: 'Shining Sea Bikeway — harbor to the ponds',
    meta: { ...BIKE[1]!, activityType: 'ride', durationMin: 55, avgHeartRate: 128, kcal: 410 },
  }),
  s4c: fix(40, '2026-07-04T09:55', BIKE[2]!, 's4'),
  s4d: fix(41, '2026-07-04T10:10', BIKE[3]!, 's4'),
  s4e: fix(42, '2026-07-04T10:25', BIKE[4]!, 's4'),
  s4f: fix(43, '2026-07-04T10:40', GOODWILL, 's4'),
  swimNote: ev(44, 'note', '2026-07-04T10:48', {
    text: 'pond swim at Goodwill Park — cold enough to reset the whole week',
    meta: { ...GOODWILL },
  }),
  postSwimSnapshot: ev(45, 'sensor_snapshot', '2026-07-04T11:05', {
    meta: { steps: 9400, batteryLevel: 0.71, batteryState: 'unplugged' },
  }),
  s5a: fix(46, '2026-07-04T11:20', LIBRARY_WALK, 's5'),
  s5b: fix(47, '2026-07-04T11:30', LIBRARY, 's5'),
  bookFairNote: ev(48, 'note', '2026-07-04T11:36', {
    text: 'book fair on the library lawn: two shelves of field guides, a first-edition Cape table',
  }),
  haulPhoto: ev(49, 'photo', '2026-07-04T12:10', {
    text: 'the haul: three field guides and a chart of Vineyard Sound',
    meta: { ...LIBRARY, width: 2048, height: 1536 },
  }),
  s6a: fix(50, '2026-07-04T12:35', TO_WF[0]!, 's6'),
  s6b: fix(51, '2026-07-04T12:50', TO_WF[1]!, 's6'),
  s6c: fix(52, '2026-07-04T13:00', WF_APPROACH, 's6'), // dropped
  s6d: fix(53, '2026-07-04T13:05', WF_HOUSE, 's6'), // dropped
  parentsNote: ev(54, 'note', '2026-07-04T13:12', {
    text: "at my parents' — unpacking, iced tea, front-porch debrief",
    meta: { ...WF_HOUSE },
  }),
  // 13:15–16:30 tracking paused (unpack, catch up) — interview-gap material
  s7a: fix(55, '2026-07-04T16:40', WF_EXIT, 's7'),
  s7b: fix(56, '2026-07-04T16:50', FRIENDS, 's7'),
  porchPhoto: ev(57, 'photo', '2026-07-04T17:05', {
    text: 'porch games with the crew',
    meta: { ...FRIENDS, width: 2048, height: 1536 },
  }),
  oystersNote: ev(58, 'note', '2026-07-04T17:40', {
    text: 'catching up, cards, somebody brought oysters',
  }),
  s8a: fix(59, '2026-07-04T18:40', TO_HEIGHTS[0]!, 's8'),
  s8b: fix(60, '2026-07-04T18:52', TO_HEIGHTS[1]!, 's8'),
  s8c: fix(61, '2026-07-04T19:00', TO_HEIGHTS[2]!, 's8'),
  s8d: fix(62, '2026-07-04T19:10', TO_HEIGHTS[3]!, 's8'),
  s8e: fix(63, '2026-07-04T19:20', HEIGHTS, 's8'),
  parkedNote: ev(64, 'note', '2026-07-04T19:25', {
    text: 'parked half a mile out; the Heights already smell like sparklers and fried clams',
  }),
  fireworksPhoto: ev(65, 'photo', '2026-07-04T21:18', {
    text: 'first shells over the harbor',
    meta: { ...HEIGHTS, width: 4032, height: 3024 },
  }),
  finalePhoto: ev(66, 'photo', '2026-07-04T21:37', {
    text: 'the big finale, whole beach lit up',
    meta: { ...HEIGHTS, width: 2048, height: 1536 },
  }),
  crewNote: ev(67, 'note', '2026-07-04T21:50', {
    text: 'fireworks with the whole crew shoulder to shoulder',
  }),
  s9a: fix(68, '2026-07-04T22:30', TO_MAIN[0]!, 's9'),
  s9b: fix(69, '2026-07-04T22:45', TO_MAIN[1]!, 's9'),
  s9c: fix(70, '2026-07-04T23:00', TO_MAIN[2]!, 's9'),
  grumpysNote: ev(71, 'note', '2026-07-04T23:42', {
    text: "last call at Grumpy's — one more round for the 4th",
    meta: { ...GRUMPYS },
  }),
  s10a: fix(72, '2026-07-05T00:15', BACK_HOME[0]!, 's10'),
  s10b: fix(73, '2026-07-05T00:30', BACK_HOME[1]!, 's10'),
  s10c: fix(74, '2026-07-05T00:38', FRIENDS, 's10'),
  couchNote: ev(75, 'note', '2026-07-05T00:45', { text: 'couch secured. good Fourth.' }),
  tripSummary: ev(76, 'trip_summary', '2026-07-05T08:55', {
    text:
      'Logan → West End → Atlantic Ave at dawn → Woods Hole harbor loop → Goodwill Park swim → ' +
      "library book fair → West Falmouth → Falmouth Heights fireworks → Grumpy's → a friend's couch.",
  }),
  tripEnd: ev(77, 'trip_end', '2026-07-05T09:05'),
} as const

/** v0.1.0 wire shape — the shipped app's on-device LLM note about the SF week. */
const legacyLlmBody = JSON.stringify({
  id: 'F4E5D6C7-B8A9-4B0C-9D1E-2F3A4B5C6D7E',
  type: 'llm',
  createdAt: et('2026-07-03T23:20'),
  text:
    'Week in SF: the agents summit, the fog over Twin Peaks, ramen twice, and a demo that ' +
    'finally landed. Summarize what I should remember for the trip page.',
  metadata: {
    model: 'SystemLanguageModel.default',
    modelAvailable: false,
    unavailableReason: 'deviceNotEligible',
    device: {
      appVersion: '0.1.0 (7)',
      batteryLevel: 0.93,
      batteryState: 'charging',
      idfv: 'D1A2B3C4-E5F6-4A5B-8C9D-0E1F2A3B4C5D',
      lowPowerMode: false,
      model: 'iPhone13,3',
      systemName: 'iOS',
      systemVersion: '26.5',
      thermalState: 'nominal',
    },
  },
})

// Upload order = capture order, except the two on-the-bus captures arrive
// after the Goodwill Park swim (signal came back) — the splice-path test.
const MAINLINE: CanonicalEvent[] = [
  E.tripStart, E.landed, E.loganFix, E.s1a, E.s1b, E.bagNote, E.s1c, E.s1d, E.s1e, E.s1f,
  E.showerNote, E.laundryNote, E.chargeSnapshot,
  E.dawnNote, E.s2a, E.s2b, E.s2c, E.s2d, E.s2e, E.s2f, E.dinerPhoto, E.busNote,
  E.s3a, E.s3b, E.s3c, E.s3d, E.s3e, E.s3f,
  E.docksNote, E.mblPhoto, E.boatsPhoto, E.bellPhoto, E.ballfieldPhoto,
  E.pieSkyPhoto, E.pausePieSky, E.pieSkyStay, E.resumePieSky,
  E.s4a, E.s4b, E.bikeWorkout, E.s4c, E.s4d, E.s4e, E.s4f, E.swimNote, E.postSwimSnapshot,
]
const LATE_BATCH: CanonicalEvent[] = [E.bournePhotoLate, E.busThoughtsLate]
const AFTERNOON: CanonicalEvent[] = [
  E.s5a, E.s5b, E.bookFairNote, E.haulPhoto,
  E.s6a, E.s6b, E.s6c, E.s6d, E.parentsNote,
  E.s7a, E.s7b, E.porchPhoto, E.oystersNote,
  E.s8a, E.s8b, E.s8c, E.s8d, E.s8e, E.parkedNote,
  E.fireworksPhoto, E.finalePhoto, E.crewNote,
  E.s9a, E.s9b, E.s9c, E.grumpysNote,
  E.s10a, E.s10b, E.s10c, E.couchNote,
  E.tripSummary, E.tripEnd,
]

// ---------------------------------------------------------------------------
// Produce rig: real handler, in-memory DynamoDB/S3 fakes
// ---------------------------------------------------------------------------

const s3Mock = mockClient(S3Client)
const ddbMock = mockClient(DynamoDBDocumentClient)
const OWNER = 'owner-token-july4'
const tokens: TokenEntry[] = [{ hash: hashToken(OWNER), role: 'owner' }]
const boundary = 'Boundary-JULY4'

function installAwsFakes(): { s3Keys: string[] } {
  const table = new Map<string, Record<string, unknown>>()
  const s3Keys: string[] = []
  const keyOf = (item: Record<string, unknown>) => `${item.pk}|${item.sk}`
  s3Mock.reset()
  ddbMock.reset()
  s3Mock.on(PutObjectCommand).callsFake((input) => {
    s3Keys.push(input.Key as string)
    return {}
  })
  ddbMock.on(PutCommand).callsFake((input) => {
    const key = keyOf(input.Item)
    if (String(input.ConditionExpression ?? '').includes('attribute_not_exists') && table.has(key)) {
      throw Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      })
    }
    table.set(key, { ...input.Item })
    return {}
  })
  ddbMock.on(GetCommand).callsFake((input) => ({ Item: table.get(keyOf(input.Key)) }))
  ddbMock.on(UpdateCommand).callsFake((input) => {
    const key = keyOf(input.Key)
    const item = table.get(key) ?? { ...input.Key }
    const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>
    for (const clause of String(input.UpdateExpression).replace(/^SET\s+/i, '').split(',')) {
      const [rawName, rawValue] = clause.split('=').map((s) => s.trim())
      item[names[rawName!] ?? rawName!] = values[rawValue!]
    }
    table.set(key, item)
    return {}
  })
  ddbMock.on(DeleteCommand).callsFake((input) => {
    table.delete(keyOf(input.Key))
    return {}
  })
  return { s3Keys }
}

describe.skipIf(!dockerUp && !process.env.WOS_GRAPH_URI)('July 4th journey e2e', () => {
  let harness: Harness
  let ports: ReturnType<Harness['makePorts']>
  let client: Client
  let server: McpServer
  /** envelopes captured off the (mocked) bus, in produce order */
  const bus: Envelope[] = []
  let s3Keys: string[]
  let legacyLlmEventId: string

  const makeHandler = () => {
    const fakes = installAwsFakes()
    s3Keys = fakes.s3Keys
    let clock = Date.parse('2026-07-04T01:39:00.000Z')
    const deps: ProduceDeps = {
      s3: new S3Client({}),
      ddb: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      sendEnvelopes: async (envelopes) => {
        bus.push(...envelopes)
      },
      loadTokens: async () => tokens,
      env: { assetsBucket: 'wos-assets', ledgerTable: 'wos-ledger' },
      // receipt clock ticks 1 s per event → seq ULIDs increase in POST order
      now: () => new Date((clock += 1000)),
    }
    return createProduceHandler(deps)
  }

  const postParts = async (handler: ReturnType<typeof createProduceHandler>, parts: Part[]) =>
    handler(
      apiEvent({
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          authorization: `Bearer ${OWNER}`,
        },
        body: multipartBody(boundary, parts),
      }),
    )

  const postOne = async (
    handler: ReturnType<typeof createProduceHandler>,
    event: CanonicalEvent | string,
    file?: { name: string; data: Buffer; filename: string; contentType: string },
  ) => {
    const parts: Part[] = [
      { name: 'event', data: typeof event === 'string' ? event : JSON.stringify(event) },
      ...(file ? [file] : []),
    ]
    return postParts(handler, parts)
  }

  beforeAll(async () => {
    harness = await startHarness()
    ports = harness.makePorts()
    const handler = makeHandler()

    // ---- Stage 1: the wire. Everything goes through the real produce path.
    for (const event of MAINLINE) {
      const attach =
        event.type === 'photo'
          ? {
              name: 'attachment',
              data: Buffer.alloc(900 * 1024, 0xd8),
              filename: `${event.eventId}.jpg`,
              contentType: 'image/jpeg',
            }
          : undefined
      const res = await postOne(handler, event, attach)
      expect(res.statusCode, `${event.type} ${event.createdAt}: ${res.body}`).toBe(202)
      // the legacy llm exchange goes up right after the charge snapshot
      if (event === E.chargeSnapshot) {
        const legacyRes = await postOne(handler, legacyLlmBody)
        expect(legacyRes.statusCode).toBe(202)
        legacyLlmEventId = parseBody(legacyRes).eventId as string
      }
    }

    // duplicate POST of the diner photo (outbox retry) → idempotent at the ledger
    const dup = await postOne(handler, E.dinerPhoto, {
      name: 'attachment',
      data: Buffer.alloc(900 * 1024, 0xd8),
      filename: `${E.dinerPhoto.eventId}.jpg`,
      contentType: 'image/jpeg',
    })
    expect(dup.statusCode).toBe(202)
    expect(parseBody(dup)).toMatchObject({ duplicate: true })

    // the two bus captures arrive late, as one batch (no attachments in batch mode)
    const late = await postParts(handler, [
      { name: 'events', data: JSON.stringify(LATE_BATCH) },
    ])
    expect(late.statusCode).toBe(202)
    expect(parseBody(late)).toEqual({ accepted: 2, duplicates: 0 })

    for (const event of AFTERNOON) {
      // fireworks at original quality blow the 4 MB attachment cap → 413
      if (event === E.fireworksPhoto) {
        const tooBig = await postOne(handler, event, {
          name: 'attachment',
          data: Buffer.alloc(4 * 1024 * 1024 + 512 * 1024, 0xd8),
          filename: 'fireworks-original.jpg',
          contentType: 'image/jpeg',
        })
        expect(tooBig.statusCode).toBe(413)
        expect(parseBody(tooBig).error).toMatch(/4 MB cap/)
      }
      const attach =
        event.type === 'photo'
          ? {
              name: 'attachment',
              data: Buffer.alloc(1200 * 1024, 0xd8),
              filename: `${event.eventId}.jpg`,
              contentType: 'image/jpeg',
            }
          : undefined
      const res = await postOne(handler, event, attach)
      expect(res.statusCode, `${event.type} ${event.createdAt}: ${res.body}`).toBe(202)
    }

    // ---- Stage 2: the graph. Deliver the bus in receipt order (per-partition
    // ordering: one trip = one partition), then re-deliver one envelope to
    // prove consumer idempotency under at-least-once delivery.
    for (const envelope of bus) {
      expect(await writeEnvelope(envelope, ports), envelope.eventId).toBe('graphed')
    }
    const dinerEnvelope = bus.find((e) => e.eventId === E.dinerPhoto.eventId)!
    expect(await writeEnvelope(dinerEnvelope, ports)).toBe('duplicate')

    // ---- Stage 3: the friend-facing MCP server, zones enforced. The ledger
    // shows the trip, which has ended, to friends.
    server = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => ZONES },
      deletedEvents: noDeletes,
      hiddenTrips: hiddenTripsFor(undefined, ledgerOf([[TRIP, null]])),
      presign: async (s3Key) => `https://assets.test/${s3Key}?X-Amz-Expires=900`,
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    client = new Client({ name: 'journey-test', version: '0.0.0' })
    await client.connect(clientTransport)
  }, 480_000)

  afterAll(async () => {
    await client?.close()
    await server?.close()
    if (harness) {
      await harness.graph.transaction(async (run) => {
        await run(
          `MATCH (t:Trip {tripId:$tripId}) OPTIONAL MATCH (t)-[:INCLUDES]->(e:Event)
           DETACH DELETE t, e`,
          { tripId: TRIP },
        )
        await run(`MATCH (d:Day) WHERE d.key STARTS WITH $prefix DETACH DELETE d`, {
          prefix: `${TRIP}#`,
        })
      })
      await harness.stop()
    }
  })

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult
    expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy()
    const first = result.content?.[0]
    if (first?.type !== 'text') throw new Error(`${name} returned no text content`)
    return JSON.parse(first.text)
  }

  /** true when a [lon, lat] position sits in a zone and is not the decoy. */
  const leaks = ([lon, lat]: [number, number]): boolean =>
    !(lat === NORTH_STATION.lat && lon === NORTH_STATION.lon) &&
    ZONES.some((zone) => pointInZone(lat, lon, zone))

  // ------------------------------------------------------------------ wire

  it('the produce path accepted the whole journey, incl. the legacy v0.1.0 llm exchange', () => {
    // mainline + legacy + late batch + afternoon; the duplicate POST and the
    // 413 attempt add nothing to the bus
    expect(bus).toHaveLength(MAINLINE.length + 1 + LATE_BATCH.length + AFTERNOON.length)
    const legacy = bus.find((e) => e.eventId === legacyLlmEventId)!
    expect(legacy.type).toBe('llm_exchange') // legacy `llm` mapped forever
    expect(legacy.tripId).toBe(TRIP) // stamped from the ledger's active trip
    expect(legacy.tzOffsetMin).toBeNull() // v0.1.0 never sent an offset
    // every photo's attachment landed in S3 under its eventId
    expect(s3Keys).toContain(`assets/${E.dinerPhoto.eventId}/attachment.jpg`)
    expect(s3Keys).toContain(`assets/${E.pieSkyPhoto.eventId}/attachment.jpg`)
  })

  // ----------------------------------------------------------------- graph

  it('graphs every event once: INCLUDES count, NEXT spine, FIRST', async () => {
    const [counts] = await harness.graph.read(
      `MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
       OPTIONAL MATCH (t)-[:INCLUDES]->(:Event)-[n:NEXT]->(:Event)
       RETURN count(DISTINCT e) AS events, count(DISTINCT n) AS nexts`,
      { tripId: TRIP },
    )
    expect(counts!.events).toBe(bus.length)
    // stays hang off INCLUDES/ON only — everything else chains NEXT
    expect(counts!.nexts).toBe(bus.length - 1 - 1)
    const [first] = await harness.graph.read(
      `MATCH (:Trip {tripId:$tripId})-[:FIRST]->(e:Event) RETURN e.eventId AS id`,
      { tripId: TRIP },
    )
    expect(first!.id).toBe(E.tripStart.eventId)
  })

  it('splices the late bus uploads between their capture-time neighbors (both spines)', async () => {
    const [row] = await harness.graph.read(
      `MATCH (pred:Event)-[:NEXT]->(photo:Event {eventId:$photo})-[:NEXT]->(succ:Event)
       RETURN pred.eventId AS pred, succ.eventId AS succ`,
      { photo: E.bournePhotoLate.eventId },
    )
    // 07:20 photo lands between the 07:05 and 07:25 fixes; the 07:30 note
    // then splices separately between 07:25 and 07:40
    expect(row).toMatchObject({ pred: E.s3b.eventId, succ: E.s3c.eventId })
    const [noteRow] = await harness.graph.read(
      `MATCH (pred:Event)-[:NEXT]->(note:Event {eventId:$note})-[:NEXT]->(succ:Event)
       RETURN pred.eventId AS pred, succ.eventId AS succ`,
      { note: E.busThoughtsLate.eventId },
    )
    expect(noteRow).toMatchObject({ pred: E.s3c.eventId, succ: E.s3d.eventId })
    const [track] = await harness.graph.read(
      `MATCH (pred:Geo)-[a:TRACK]->(photo:Geo {eventId:$photo})-[b:TRACK]->(succ:Geo)
       RETURN pred.eventId AS pred, succ.eventId AS succ, a.meters AS inM, b.meters AS outM`,
      { photo: E.bournePhotoLate.eventId },
    )
    expect(track).toMatchObject({ pred: E.s3b.eventId, succ: E.s3c.eventId })
    expect(track!.inM as number).toBeGreaterThan(0)
    // the late note (no coords) re-anchors AT its nearest-in-time fix
    const [anchor] = await harness.graph.read(
      `MATCH (:Event {eventId:$note})-[:AT]->(g:Geo) RETURN g.eventId AS id`,
      { note: E.busThoughtsLate.eventId },
    )
    expect(anchor!.id).toBe(E.s3c.eventId)
  })

  it('buckets the trip into three local Days despite UTC rolling over mid-evening', async () => {
    const rows = await harness.graph.read(
      `MATCH (:Trip {tripId:$tripId})-[:COVERS]->(d:Day) RETURN d.date AS date ORDER BY d.date`,
      { tripId: TRIP },
    )
    expect(rows.map((r) => r.date)).toEqual(['2026-07-03', '2026-07-04', '2026-07-05'])
  })

  it('fires exactly one bot job — the @bot coffee photo — and archives the trip', async () => {
    expect(ports.botJobs.map((j) => j.eventId)).toEqual([E.pieSkyPhoto.eventId])
    const [trip] = await harness.graph.read(
      `MATCH (t:Trip {tripId:$tripId}) RETURN t.status AS status, t.summary AS summary`,
      { tripId: TRIP },
    )
    expect(trip).toMatchObject({ status: 'archived' })
    expect(trip!.summary).toMatch(/Grumpy/)
  })

  it('keeps device metadata out of the graph entirely (§6.1)', async () => {
    const rows = await harness.graph.read(
      `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
       WHERE e.batteryLevel IS NOT NULL OR e.idfv IS NOT NULL OR e.model IS NOT NULL
       RETURN count(e) AS leaked`,
      { tripId: TRIP },
    )
    expect(rows[0]!.leaked).toBe(0)
  })

  // ------------------------------------------------------------------- mcp

  it('get_route: the West End collapses to a single North Station decoy; West Falmouth is a gap', async () => {
    const route = (await call('get_route', { tripId: TRIP })) as {
      geometry: { coordinates: [number, number][] }
    }
    const coords = route.geometry.coordinates
    expect(coords.length).toBeGreaterThan(20)
    expect(coords.filter(leaks)).toEqual([])
    const decoys = coords.filter(
      ([lon, lat]) => lat === NORTH_STATION.lat && lon === NORTH_STATION.lon,
    )
    // overnight run of home fixes (arrival + departure + laundry note) → ONE decoy
    expect(decoys).toHaveLength(1)
    // no West Falmouth stand-in at all: the gap is the feature
    expect(coords.some(([lon, lat]) => pointInZone(lat, lon, WEST_FALMOUTH))).toBe(false)
  })

  it('get_timeline: home-anchored events read as North Station; the drop-zone note keeps its text, loses its coords', async () => {
    const { events } = (await call('get_timeline', { tripId: TRIP, limit: 200 })) as {
      events: Record<string, unknown>[]
    }
    const byId = new Map(events.map((e) => [e.eventId, e]))
    // the on-device LLM exchange anchors to the laundry-note Geo → masked
    const llm = byId.get(legacyLlmEventId)
    expect(llm).toBeDefined()
    expect(llm).toMatchObject({ type: 'llm_exchange', lat: NORTH_STATION.lat, lon: NORTH_STATION.lon })
    // shower note AT-anchors to the 22:29 home fix → masked
    expect(byId.get(E.showerNote.eventId)).toMatchObject({
      lat: NORTH_STATION.lat,
      lon: NORTH_STATION.lon,
    })
    // DECISION (S5): the West Falmouth porch note survives with nulled
    // coordinates — matching the published page, where its text was always
    // public. Friends' agents no longer see LESS than the public blog.
    expect(byId.get(E.parentsNote.eventId)).toMatchObject({
      type: 'note',
      text: "at my parents' — unpacking, iced tea, front-porch debrief",
      lat: null,
      lon: null,
    })
    // Woods Hole content is untouched
    expect(byId.get(E.pieSkyPhoto.eventId)).toMatchObject({ lat: PIE_SKY.lat, lon: PIE_SKY.lon })
  })

  it('where_at during the home night answers "North Station", never the real block', async () => {
    const answer = (await call('where_at', { iso_time: '2026-07-04T03:30:00Z' })) as {
      nearestFix: { lat: number; lon: number } | null
    }
    expect(answer.nearestFix).toMatchObject({ lat: NORTH_STATION.lat, lon: NORTH_STATION.lon })
  })

  it('query_graph rows are masked/dropped even via the escape hatch', async () => {
    // query_graph answers the owner token only
    const owner = createWosMcpServer({
      graph: harness.graph,
      zones: { load: async () => ZONES },
      deletedEvents: noDeletes,
      hiddenTrips: { load: async () => new Set<string>() },
      presign: async (s3Key) => `https://assets.test/${s3Key}?X-Amz-Expires=900`,
      role: 'owner',
    })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await owner.connect(serverTransport)
    const ownerClient = new Client({ name: 'journey-test-owner', version: '0.0.0' })
    await ownerClient.connect(clientTransport)
    let result: CallToolResult
    try {
      result = (await ownerClient.callTool({
        name: 'query_graph',
        arguments: {
          cypher:
            'MATCH (t:Trip {tripId:$tripId})-[:INCLUDES]->(g:Geo) ' +
            'RETURN g.eventId AS eventId, g.lat AS lat, g.lon AS lon ORDER BY g.t',
          params: { tripId: TRIP },
        },
      })) as CallToolResult
    } finally {
      await ownerClient.close()
      await owner.close()
    }
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    const { rows } = JSON.parse((result.content[0] as { text: string }).text) as {
      rows: { eventId: string; lat: number; lon: number }[]
    }
    expect(rows.length).toBeGreaterThan(10)
    for (const row of rows) {
      expect(leaks([row.lon, row.lat]), `${row.eventId} leaked ${row.lat},${row.lon}`).toBe(false)
    }
    expect(rows.some((r) => r.lat === NORTH_STATION.lat)).toBe(true)
    // S5: the WF house fix row survives as a coordinate-less husk — its
    // lat/lon null out; the real position never leaves. (The route
    // LineString still shows a clean gap — scrubLineStringCoords drops.)
    const wfFix = rows.find((r) => r.eventId === E.s6d.eventId)
    expect(wfFix).toMatchObject({ lat: null, lon: null })
  })

  it('§7.4 sweep: no output ever contains battery, idfv, or a zone-interior coordinate', async () => {
    const outputs = [
      await call('list_trips'),
      await call('get_trip', { tripId: TRIP }),
      await call('get_route', { tripId: TRIP }),
      await call('get_timeline', { tripId: TRIP, limit: 200 }),
      await call('get_stays', { tripId: TRIP }),
      await call('where_at', { iso_time: '2026-07-04T03:30:00Z' }),
    ]
    const text = JSON.stringify(outputs)
    expect(text).not.toMatch(/battery/i)
    expect(text).not.toMatch(/idfv/i)
    expect(text).not.toContain(String(HOME.lat))
    expect(text).not.toContain(String(HOME_APPROACH.lat))
    expect(text).not.toContain(String(WF_HOUSE.lat))
    expect(text).not.toContain(String(WF_APPROACH.lat))
  })

  // -------------------------------------------------------------- publisher

  it('publishes data.json/live.json with the same mask/drop story', async () => {
    const writer = memoryWebWriter()
    const result = await publishTrip(TRIP, {
      source: createGraphTripSource(harness.graph),
      loadZones: async () => ZONES,
      assets: { publishPhoto: async () => null },
      writer,
    })
    expect(result.status).toBe('archived')

    const data = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
    liveJsonSchema.parse(writer.files.get(`trips/${TRIP}/live.json`))

    expect(data.trip.stats.days).toBe(3)
    expect(data.route.coordinates.filter(leaks)).toEqual([])
    expect(
      data.route.coordinates.filter(
        ([lon, lat]) => lat === NORTH_STATION.lat && lon === NORTH_STATION.lon,
      ),
    ).toHaveLength(1)

    const byId = new Map(data.events.map((e) => [e.id, e]))
    // West Falmouth note publishes its text but no location — and since S5,
    // MCP agrees (row kept, coords nulled): one story on every surface
    expect(byId.get(E.parentsNote.eventId)).toMatchObject({ coords: null })
    expect(byId.get(E.parentsNote.eventId)?.text).toMatch(/front-porch/)
    // home-anchored shower note publishes at the decoy
    expect(byId.get(E.showerNote.eventId)?.coords).toEqual([NORTH_STATION.lon, NORTH_STATION.lat])
    // the fireworks photos made it (compressed retry after the 413)
    expect(byId.get(E.fireworksPhoto.eventId)?.text).toMatch(/first shells/)
    // Pie In The Sky dwell survives with its duration
    expect(data.stays).toContainEqual(
      expect.objectContaining({ durationMin: 35 }),
    )
    const text = JSON.stringify(data)
    expect(text).not.toContain(String(HOME.lat))
    expect(text).not.toContain(String(WF_HOUSE.lat))
  })

  it('the on-device LLM exchange never reaches the published page (llm_exchange is not a published type)', async () => {
    const writer = memoryWebWriter()
    await publishTrip(TRIP, {
      source: createGraphTripSource(harness.graph),
      loadZones: async () => ZONES,
      assets: { publishPhoto: async () => null },
      writer,
    })
    const data = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
    expect(data.events.some((e) => e.id === legacyLlmEventId)).toBe(false)
  })

  // ------------------------------------------------- S6/S9: new event types

  it('S6: pause/resume markers graph as :Event:Marker, chain the spine, and publish', async () => {
    const rows = (await harness.graph.read(
      `MATCH (:Trip {tripId:$tripId})-[:INCLUDES]->(e:Event)
       WHERE e.type IN ['trip_pause','trip_resume']
       RETURN e.eventId AS id, labels(e) AS labels ORDER BY e.t`,
      { tripId: TRIP },
    )) as { id: string; labels: string[] }[]
    expect(rows.map((r) => r.id)).toEqual([E.pausePieSky.eventId, E.resumePieSky.eventId])
    for (const row of rows) expect([...row.labels].sort()).toEqual(['Event', 'Marker'])

    // markers chain NEXT like any event (the 08:50 stay hangs off-spine), so
    // the 08:48 pause chains straight to the 09:24 resume
    const [next] = await harness.graph.read(
      `MATCH (:Event {eventId:$pause})-[:NEXT]->(b:Event) RETURN b.eventId AS id`,
      { pause: E.pausePieSky.eventId },
    )
    expect(next!.id).toBe(E.resumePieSky.eventId)

    // friends' agents can see the intentional quiet span…
    const { events } = (await call('get_timeline', {
      tripId: TRIP,
      types: ['trip_pause', 'trip_resume'],
    })) as { events: { eventId: string }[] }
    expect(events.map((e) => e.eventId).sort()).toEqual(
      [E.pausePieSky.eventId, E.resumePieSky.eventId].sort(),
    )

    // …and so can the published page (PUBLISHED_EVENT_TYPES includes markers)
    const writer = memoryWebWriter()
    await publishTrip(TRIP, {
      source: createGraphTripSource(harness.graph),
      loadZones: async () => ZONES,
      assets: { publishPhoto: async () => null },
      writer,
    })
    const data = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
    const types = new Map(data.events.map((e) => [e.id, e.type]))
    expect(types.get(E.pausePieSky.eventId)).toBe('trip_pause')
    expect(types.get(E.resumePieSky.eventId)).toBe('trip_resume')
    // the responder's gap-finder skipping this span is pinned in
    // services/responder/test/gaps.test.ts ("paused spans are intentional")
  })

  it('S9: the bike-path workout is :Event:Workout:Geo; health metrics never surface', async () => {
    const [node] = await harness.graph.read(
      `MATCH (e:Event {eventId:$id}) RETURN labels(e) AS labels, properties(e) AS props`,
      { id: E.bikeWorkout.eventId },
    )
    expect(([...(node!.labels as string[])]).sort()).toEqual(['Event', 'Geo', 'Workout'])
    const props = node!.props as Record<string, unknown>
    expect(props.activityType).toBe('ride')
    expect(props.durationMin).toBe(55)
    // HealthKit-ish metrics stay in the wire meta, never on the node (§6.1)
    expect('avgHeartRate' in props).toBe(false)
    expect('kcal' in props).toBe(false)

    const { events } = (await call('get_timeline', { tripId: TRIP, types: ['workout'] })) as {
      events: { eventId: string; lat: number; lon: number }[]
    }
    expect(events.map((e) => e.eventId)).toEqual([E.bikeWorkout.eventId])
    expect(events[0]).toMatchObject({ lat: BIKE[1]!.lat, lon: BIKE[1]!.lon })

    const writer = memoryWebWriter()
    await publishTrip(TRIP, {
      source: createGraphTripSource(harness.graph),
      loadZones: async () => ZONES,
      assets: { publishPhoto: async () => null },
      writer,
    })
    const data = dataJsonSchema.parse(writer.files.get(`trips/${TRIP}/data.json`))
    const workout = data.events.find((e) => e.id === E.bikeWorkout.eventId)
    expect(workout).toMatchObject({
      type: 'workout',
      coords: [BIKE[1]!.lon, BIKE[1]!.lat],
    })
    expect(workout?.text).toMatch(/Shining Sea/)
    expect(JSON.stringify(data)).not.toMatch(/avgHeartRate|kcal/i)
  })

  // -------------------------------------------------------- deferred seams

  it.todo('share-from-Photos retro import with EXIF → :Photo:Geo:Imported (WB-7 in-app importer)')
  it.todo('KG-connected LLM: the responder cannot write notes/links back into the graph today')
})
