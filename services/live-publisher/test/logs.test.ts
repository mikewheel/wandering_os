import { describe, expect, it } from 'vitest'
import { createLogger, TOPICS } from '@wos/shared'
import { createLivePublisherHandler } from '../src/live.js'
import { at, eid, fakeWorld, makeEnvelope } from './helpers.js'

const TRIP = 'test-live-logs-1'

const seed = () => [
  makeEnvelope({ eventId: eid(1), type: 'trip_start', tripId: TRIP, text: 'Logs · Jul 2026', createdAt: at(0) }),
  makeEnvelope({ eventId: eid(2), type: 'note', tripId: TRIP, text: 'hello', createdAt: at(60) }),
]

/** Forwarded records as the ESM delivers them, with headers. */
const forwarded = (messages: { value: unknown; headers?: Record<string, string> }[]) => ({
  records: {
    [`${TOPICS.graphed}-4`]: messages.map((message, i) => ({
      topic: TOPICS.graphed,
      partition: 4,
      offset: 880 + i,
      timestamp: Date.now(),
      key: null,
      value: Buffer.from(JSON.stringify(message.value)).toString('base64'),
      headers: Object.entries(message.headers ?? {}).map(([name, value]) => ({
        [name]: [...Buffer.from(value)],
      })),
    })),
  },
})

describe('the batch line (docs/OBSERVABILITY.md)', () => {
  it('names every event of the batch before it loads or writes anything', async () => {
    const world = fakeWorld({ store: seed() })
    const lines: Record<string, unknown>[] = []
    const workWhenLogged: number[] = []
    const log = createLogger('live-publisher', (line) => {
      workWhenLogged.push(world.loads.trips.length + world.writer.puts.length)
      lines.push(JSON.parse(line) as Record<string, unknown>)
    })
    await createLivePublisherHandler({ ...world.deps, log })(
      forwarded([
        { value: seed()[0] },
        { value: { schema: 'live_stats.v1', tripId: TRIP, windowEnd: at(90), km: 1, events: 2 } },
        { value: seed()[1] },
      ]),
    )

    expect(lines[0]).toMatchObject({
      level: 'info',
      component: 'live-publisher',
      msg: 'batch',
      count: 3,
      eventIds: [eid(1), eid(2)],
      spans: ['wos.graphed.v1/4:880-882'],
    })
    expect(workWhenLogged[0]).toBe(0)
    expect(world.writer.puts.length).toBeGreaterThan(0)
  })

  it('carries the request ids and the replay mark of the forwarded records', async () => {
    const world = fakeWorld({ store: seed() })
    await createLivePublisherHandler(world.deps)(
      forwarded([
        { value: seed()[0], headers: { 'wos-request-id': 'Ix2rChLRIAMEZIw=' } },
        { value: seed()[1], headers: { 'wos-replay': 'true' } },
      ]),
    )
    expect(world.logs[0]).toMatchObject({
      msg: 'batch',
      requestIds: ['Ix2rChLRIAMEZIw='],
      replay: true,
    })
  })
})
