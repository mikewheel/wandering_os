import { describe, expect, it, vi } from 'vitest'
import { botReplyIdFor, type Envelope, type RunFn } from '@wos/shared'
import type { ReplyRequest } from '../src/provider.js'
import {
  SYSTEM_PROMPT,
  respond,
  shouldAttachImage,
  type ResponderPorts,
} from '../src/respond.js'

const at = (iso: string): number => Date.parse(iso)
const NOW = new Date('2026-07-02T18:00:00.000Z')

const asking = (partial: Partial<Envelope>): Envelope => ({
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000042',
  type: 'photo',
  createdAt: '2026-06-28T20:55:00.000Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: null,
  text: '@bot what do you think of this place?',
  meta: { lat: 37.7604, lon: -122.4311 },
  seq: '01JZ8YB2C3D4E5F6G7H8J9K0M1',
  ...partial,
})

/** Graph rows keyed by a substring of the cypher — a fake GraphClient.read. */
const fakeGraph = (rowsFor: Record<string, Record<string, unknown>[]>): RunFn => {
  return async (cypher) => {
    for (const [needle, rows] of Object.entries(rowsFor)) {
      if (cypher.includes(needle)) return rows
    }
    return []
  }
}

const makePorts = (overrides: Partial<ResponderPorts> = {}) => {
  const emitted: Envelope[] = []
  const provider = { reply: vi.fn(async (_request: ReplyRequest) => 'A grounded, curious reply.') }
  const ports: ResponderPorts = {
    graphRead: fakeGraph({
      'RETURN t.name': [
        { name: 'SF · Jun–Jul 2026', startedAt: '2026-06-27T17:00:00.000Z', status: 'live', tz: -420 },
      ],
    }),
    provider,
    fetchImage: vi.fn(async () => ({ mediaType: 'image/jpeg' as const, base64: 'aW1n' })),
    reserveDailySlot: vi.fn(async () => true),
    isDeleted: vi.fn(async () => false),
    claimCapNotice: vi.fn(async () => false),
    listInboxAskedGaps: vi.fn(async () => []),
    loadZones: vi.fn(async () => []),
    emitReply: vi.fn(async (reply: Envelope) => {
      emitted.push(reply)
    }),
    now: () => NOW,
    ...overrides,
  }
  return { ports, emitted, provider }
}

describe('privacy: in-zone coordinates never reach the model (§7.3 applies to the prompt)', () => {
  it('omits zone-interior coords from the rendered context and hardens the system prompt', async () => {
    const { ports, provider } = makePorts({
      loadZones: vi.fn(async () => [
        { id: 'z1', name: 'home', center: { lat: 37.775, lon: -122.42 }, radiusM: 400, kind: 'home' as const },
      ]),
      graphRead: fakeGraph({
        'RETURN t.name': [
          { name: 'SF · Jun–Jul 2026', startedAt: '2026-06-27T17:00:00.000Z', status: 'live', tz: -420 },
        ],
        'coalesce(e.lat, g.lat)': [
          // one fix inside the zone, one outside
          { type: 'location_stream', t: Date.parse('2026-06-27T18:00:00Z'), text: null, lat: 37.7751, lon: -122.4201 },
          { type: 'note', t: Date.parse('2026-06-27T18:10:00Z'), text: 'far away', lat: 37.7, lon: -122.5 },
        ],
      }),
    })
    await respond(asking({ text: '@bot where have I been?' }), ports)
    const request = provider.reply.mock.calls[0]![0]
    expect(request.context).not.toContain('37.775')
    expect(request.context).toContain('37.700') // exterior coords still render
    expect(request.system).toContain('Never repeat raw GPS coordinates')
  })

  it('mask zones relocate in-zone coords to the mask target before prompting', async () => {
    const { ports, provider } = makePorts({
      loadZones: vi.fn(async () => [
        {
          id: 'z-we',
          name: 'West End',
          center: { lat: 37.775, lon: -122.42 },
          radiusM: 400,
          kind: 'home' as const,
          maskTo: { lat: 37.7722, lon: -122.4167, name: 'North Station' },
        },
      ]),
      graphRead: fakeGraph({
        'RETURN t.name': [
          { name: 'July 4th · 2026', startedAt: '2026-07-03T21:00:00.000Z', status: 'live', tz: -240 },
        ],
        'coalesce(e.lat, g.lat)': [
          { type: 'note', t: Date.parse('2026-07-04T02:00:00Z'), text: 'laundry attempt', lat: 37.7751, lon: -122.4201 },
        ],
      }),
    })
    await respond(asking({ text: '@bot how was the night?' }), ports)
    const request = provider.reply.mock.calls[0]![0]
    expect(request.context).not.toContain('37.775,') // true in-zone coord never renders
    expect(request.context).toContain('37.772') // the decoy platform renders instead
  })
})

describe('guards (PRD §8.2)', () => {
  it('never responds to bot_reply jobs — no provider call, no emit, no cap slot', async () => {
    const { ports, provider } = makePorts()
    const outcome = await respond(asking({ type: 'bot_reply', text: '@bot echo' }), ports)
    expect(outcome).toBe('skipped_bot_reply')
    expect(provider.reply).not.toHaveBeenCalled()
    expect(ports.emitReply).not.toHaveBeenCalled()
    expect(ports.reserveDailySlot).not.toHaveBeenCalled()
  })

  it('skips jobs whose text is not a trigger (defense in depth)', async () => {
    const { ports, provider } = makePorts()
    const outcome = await respond(asking({ text: 'just a note' }), ports)
    expect(outcome).toBe('skipped_not_trigger')
    expect(provider.reply).not.toHaveBeenCalled()
    expect(ports.emitReply).not.toHaveBeenCalled()
  })

  it('skips a question that was deleted before its turn, by itself or with its trip, and spends no slot', async () => {
    const { ports, provider } = makePorts({ isDeleted: vi.fn(async () => true) })
    expect(await respond(asking({}), ports)).toBe('skipped_deleted')
    expect(ports.isDeleted).toHaveBeenCalledWith('trip-1', asking({}).eventId)
    expect(ports.reserveDailySlot).not.toHaveBeenCalled()
    expect(ports.claimCapNotice).not.toHaveBeenCalled()
    expect(provider.reply).not.toHaveBeenCalled()
    expect(ports.emitReply).not.toHaveBeenCalled()
  })

  it('asks the ledger about triggers only', async () => {
    const { ports } = makePorts()
    await respond(asking({ text: 'just a note' }), ports)
    await respond(asking({ type: 'bot_reply' }), ports)
    expect(ports.isDeleted).not.toHaveBeenCalled()
  })

  it('stops at the daily cap — slot refused → no provider call, no reply', async () => {
    const { ports, provider } = makePorts({ reserveDailySlot: vi.fn(async () => false) })
    const outcome = await respond(asking({}), ports)
    expect(outcome).toBe('capped')
    expect(ports.reserveDailySlot).toHaveBeenCalledWith('2026-07-02') // UTC day of now()
    expect(provider.reply).not.toHaveBeenCalled()
    expect(ports.emitReply).not.toHaveBeenCalled()
  })

  it('says so once when the cap is reached, without a model call', async () => {
    const { ports, emitted, provider } = makePorts({
      reserveDailySlot: vi.fn(async () => false),
      claimCapNotice: vi.fn(async () => true),
    })
    const question = asking({})
    expect(await respond(question, ports)).toBe('capped')
    expect(ports.claimCapNotice).toHaveBeenCalledWith('2026-07-02', question.eventId)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ type: 'bot_reply', meta: { replyTo: question.eventId } })
    expect(emitted[0]!.text).toMatch(/reply limit/)
    expect(provider.reply).not.toHaveBeenCalled()
  })

  it('provider failure propagates (→ ESM retry → DLT) without emitting a partial reply', async () => {
    const { ports } = makePorts()
    ;(ports.provider.reply as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('anthropic outage'))
    await expect(respond(asking({}), ports)).rejects.toThrow('anthropic outage')
    expect(ports.emitReply).not.toHaveBeenCalled()
  })
})

describe('normal replies (PRD §8.1)', () => {
  it('assembles context, sees the photo, and emits the canonical bot_reply', async () => {
    const { ports, emitted, provider } = makePorts({
      graphRead: fakeGraph({
        'RETURN t.name': [{ name: 'SF · Jun–Jul 2026', startedAt: '2026-06-27T17:00:00.000Z', status: 'live', tz: -420 }],
        'coalesce(e.lat, g.lat)': [
          { type: 'photo', t: at('2026-06-28T20:26:00Z'), text: 'Tiny shop', lat: 37.7621, lon: -122.4352 },
        ],
      }),
      fetchImage: vi.fn(async () => ({ mediaType: 'image/jpeg' as const, base64: 'cGhvdG8=' })),
    })
    const ask = asking({ meta: { s3Key: 'assets/42/attachment.jpg', mime: 'image/jpeg', lat: 37.7604, lon: -122.4311 } })
    const outcome = await respond(ask, ports)

    expect(outcome).toBe('replied')
    expect(ports.fetchImage).toHaveBeenCalledWith('assets/42/attachment.jpg')
    const request = provider.reply.mock.calls[0]![0]
    expect(request.system).toBe(SYSTEM_PROMPT)
    expect(request.image?.base64).toBe('cGhvdG8=')
    expect(request.context).toContain('Trip: SF · Jun–Jul 2026 (live)')
    expect(request.context).toContain('[13:26 photo] "Tiny shop" @ 37.762,-122.435')
    expect(request.context).toContain('Latest message from Mike:')
    expect(request.context).toContain('@bot what do you think of this place?')

    const reply = emitted[0]!
    expect(reply.type).toBe('bot_reply')
    expect(reply.text).toBe('A grounded, curious reply.')
    expect(reply.tripId).toBe('trip-1')
    expect(reply.tzOffsetMin).toBe(-420)
    expect(reply.createdAt).toBe(NOW.toISOString())
    expect(reply.meta.replyTo).toBe(ask.eventId)
    expect(reply.meta.gapStart).toBeUndefined()
  })

  it('duplicate delivery of the same job produces the same reply eventId (idempotent downstream)', async () => {
    const first = makePorts()
    const second = makePorts()
    await respond(asking({}), first.ports)
    await respond(asking({}), second.ports)
    expect(first.emitted[0]!.eventId).toBe(second.emitted[0]!.eventId)
    // the graph-writer finds the reply by this id when the question is deleted
    expect(first.emitted[0]!.eventId).toBe(botReplyIdFor(asking({}).eventId))
  })

  it('skips the image for non-image attachments and untripped asks still get replies', async () => {
    const { ports, emitted, provider } = makePorts()
    const ask = asking({
      type: 'audio',
      tripId: null,
      text: '@bot thoughts?',
      meta: { s3Key: 'assets/42/attachment.m4a', mime: 'audio/m4a' },
    })
    const outcome = await respond(ask, ports)
    expect(outcome).toBe('replied')
    expect(ports.fetchImage).not.toHaveBeenCalled()
    const request = provider.reply.mock.calls[0]![0]
    expect(request.image).toBeUndefined()
    expect(request.context).toContain('No trip context')
    expect(emitted[0]!.tripId).toBeNull()
  })
})

describe('interview mode (PRD §8.1, acceptance §8.3)', () => {
  const tripRows: Record<string, unknown>[] = [
    { eventId: 'e05', type: 'photo', t: at('2026-06-28T18:04:00Z'), text: 'Ferry building', lat: 37.7955, lon: -122.3937 },
    { eventId: 'e06', type: 'note', t: at('2026-06-28T20:40:00Z'), text: 'Ramen was worth it', lat: null, lon: null },
    { eventId: 'e07', type: 'location', t: at('2026-06-28T20:45:00Z'), text: null, lat: 37.7621, lon: -122.4348 },
    { eventId: 'e08', type: 'location', t: at('2026-06-28T21:15:00Z'), text: null, lat: 37.8087, lon: -122.4098 },
  ]

  const interviewGraph = (askedRows: Record<string, unknown>[] = []) =>
    fakeGraph({
      'RETURN t.name': [{ name: 'SF · Jun–Jul 2026', status: 'live', tz: -420 }],
      'ORDER BY e.t ASC': tripRows,
      '(r:Reply)': askedRows,
    })

  it('asks ONE concrete question about the largest gap, stamped with meta.gapStart/gapEnd — no model call', async () => {
    const { ports, emitted, provider } = makePorts({ graphRead: interviewGraph() })
    const outcome = await respond(asking({ type: 'note', text: '@bot interview', meta: {} }), ports)

    expect(outcome).toBe('interviewed')
    expect(provider.reply).not.toHaveBeenCalled() // deterministic template, zero model spend
    const reply = emitted[0]!
    expect(reply.type).toBe('bot_reply')
    expect(reply.meta.replyTo).toBe(asking({}).eventId)
    expect(reply.meta.gapStart).toBe('2026-06-28T18:04:00.000Z')
    expect(reply.meta.gapEnd).toBe('2026-06-28T20:40:00.000Z')
    expect(reply.text).toContain('11:04')
    expect(reply.text).toContain('13:40')
    expect(reply.text).toContain('Ferry building')
  })

  it('second invocation excludes the asked gap (from Reply nodes) and surfaces the next one', async () => {
    const { ports, emitted } = makePorts({
      graphRead: interviewGraph([
        { gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' },
      ]),
    })
    const outcome = await respond(asking({ type: 'note', text: '@bot interview', meta: {} }), ports)
    expect(outcome).toBe('interviewed')
    expect(emitted[0]!.meta.gapStart).toBe('2026-06-28T20:45:00.000Z') // the TRACK jump
    expect(emitted[0]!.text).toMatch(/km/)
  })

  it('also excludes gaps recorded only in the inbox (graph props not yet whitelisted)', async () => {
    const { ports, emitted } = makePorts({
      graphRead: interviewGraph(),
      listInboxAskedGaps: vi.fn(async () => [
        { gapStart: '2026-06-28T18:04:00.000Z', gapEnd: '2026-06-28T20:40:00.000Z' },
        { gapStart: '2026-06-28T20:45:00.000Z', gapEnd: '2026-06-28T21:15:00.000Z' },
      ]),
    })
    await respond(asking({ type: 'note', text: '@bot interview', meta: {} }), ports)
    expect(emitted[0]!.meta.gapStart).toBeUndefined() // all gaps asked → friendly no-gap reply
    expect(emitted[0]!.text).toMatch(/no .*gaps|continuous/i)
  })

  it('replies gracefully when the trail has no gaps at all', async () => {
    const { ports, emitted, provider } = makePorts({
      graphRead: fakeGraph({
        'RETURN t.name': [{ name: 'SF', status: 'live', tz: -420 }],
        'ORDER BY e.t ASC': [
          { eventId: 'a', type: 'note', t: 0, text: 'x', lat: null, lon: null },
          { eventId: 'b', type: 'note', t: 60_000, text: 'y', lat: null, lon: null },
        ],
      }),
    })
    const outcome = await respond(asking({ type: 'note', text: '@bot interview', meta: {} }), ports)
    expect(outcome).toBe('no_gaps')
    expect(provider.reply).not.toHaveBeenCalled()
    expect(emitted[0]!.type).toBe('bot_reply')
  })

  it('an untripped interview ask explains it needs a trip', async () => {
    const { ports, emitted } = makePorts()
    const outcome = await respond(
      asking({ type: 'note', tripId: null, text: '@bot interview', meta: {} }),
      ports,
    )
    expect(outcome).toBe('no_gaps')
    expect(emitted[0]!.text).toMatch(/trip/i)
  })
})

describe('shouldAttachImage', () => {
  const base = asking({})
  it('attaches for image mimes and for photos without a mime', () => {
    expect(shouldAttachImage({ ...base, meta: { s3Key: 'k', mime: 'image/jpeg' } })).toBe('k')
    expect(shouldAttachImage({ ...base, type: 'photo', meta: { s3Key: 'k' } })).toBe('k')
  })
  it('skips non-image mimes, missing keys, and non-photo types without a mime', () => {
    expect(shouldAttachImage({ ...base, meta: { s3Key: 'k', mime: 'audio/m4a' } })).toBeUndefined()
    expect(shouldAttachImage({ ...base, meta: {} })).toBeUndefined()
    expect(shouldAttachImage({ ...base, type: 'audio', meta: { s3Key: 'k' } })).toBeUndefined()
  })
})
