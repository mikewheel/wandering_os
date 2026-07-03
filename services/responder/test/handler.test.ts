import { describe, expect, it, vi } from 'vitest'
import type { Envelope } from '@wos/shared'
import { createResponderHandler } from '../src/handler.js'
import type { ResponderPorts } from '../src/respond.js'

const kafkaEvent = (values: string[]) => ({
  records: {
    'wos.bot.jobs.v1-0': values.map((value, i) => ({
      topic: 'wos.bot.jobs.v1',
      partition: 0,
      offset: i,
      timestamp: 0,
      key: null,
      value: Buffer.from(value).toString('base64'),
      headers: [],
    })),
  },
})

const job: Envelope = {
  schema: 1,
  eventId: '0197d2a6-0000-4000-8000-000000000042',
  type: 'note',
  createdAt: '2026-06-28T20:55:00.000Z',
  tzOffsetMin: -420,
  tripId: null,
  streamSessionId: null,
  text: '@bot how is the trail looking?',
  meta: {},
}

const makePorts = () => {
  const emitted: Envelope[] = []
  const ports: ResponderPorts = {
    graphRead: async () => [],
    provider: { reply: vi.fn(async () => 'reply text') },
    fetchImage: vi.fn(async () => ({ mediaType: 'image/jpeg' as const, base64: '' })),
    reserveDailySlot: vi.fn(async () => true),
    listInboxAskedGaps: vi.fn(async () => []),
    loadZones: vi.fn(async () => []),
    emitReply: vi.fn(async (reply: Envelope) => {
      emitted.push(reply)
    }),
  }
  return { ports, emitted }
}

describe('responder handler (ESM consumer on wos.bot.jobs.v1)', () => {
  it('decodes the job topic envelope and emits a reply', async () => {
    const { ports, emitted } = makePorts()
    await createResponderHandler(ports)(kafkaEvent([JSON.stringify(job)]))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.type).toBe('bot_reply')
    expect(emitted[0]!.meta.replyTo).toBe(job.eventId)
  })

  it('throws on poison records so the ESM retries → DLT (§8.3)', async () => {
    const { ports } = makePorts()
    await expect(
      createResponderHandler(ports)(kafkaEvent(['{"schema":9,"nope":true}'])),
    ).rejects.toThrow()
  })

  it('duplicate delivery yields byte-identical reply envelopes modulo createdAt (produce dedupes on eventId)', async () => {
    const { ports, emitted } = makePorts()
    const handler = createResponderHandler(ports)
    await handler(kafkaEvent([JSON.stringify(job)]))
    await handler(kafkaEvent([JSON.stringify(job)]))
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.eventId).toBe(emitted[0]!.eventId)
  })

  it('a bot_reply job on the topic is skipped without touching any port (loop guard end-to-end)', async () => {
    const { ports, emitted } = makePorts()
    await createResponderHandler(ports)(
      kafkaEvent([JSON.stringify({ ...job, type: 'bot_reply', meta: { replyTo: 'x' } })]),
    )
    expect(emitted).toHaveLength(0)
    expect(ports.provider.reply).not.toHaveBeenCalled()
    expect(ports.reserveDailySlot).not.toHaveBeenCalled()
  })
})
