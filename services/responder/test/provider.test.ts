import { beforeEach, describe, expect, it, vi } from 'vitest'

const create = vi.fn()

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create }
    constructor(readonly options: { apiKey?: string }) {
      MockAnthropic.lastOptions = options
    }
    static lastOptions: { apiKey?: string } | undefined
  },
}))

const { createAnthropicProvider, DEFAULT_MODEL } = await import('../src/provider.js')

const textResponse = (text: string) => ({
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
})

describe('createAnthropicProvider (PRD §8.1 step 3 — mocked Anthropic)', () => {
  beforeEach(() => create.mockReset())

  it('calls the messages API with the verified sonnet default, max_tokens 600, and the system prompt', async () => {
    create.mockResolvedValue(textResponse('A concrete, curious reply.'))
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'sk-test' })
    const reply = await provider.reply({ system: 'You are the traveling companion…', context: 'Trip: …' })

    expect(reply).toBe('A concrete, curious reply.')
    expect(create).toHaveBeenCalledWith({
      model: DEFAULT_MODEL,
      max_tokens: 600,
      system: 'You are the traveling companion…',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Trip: …' }] }],
    })
  })

  it('honors the WOS_MODEL env override (haiku fallback, PRD §8.2)', async () => {
    create.mockResolvedValue(textResponse('ok'))
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'k', WOS_MODEL: 'claude-haiku-4-5' })
    await provider.reply({ system: 's', context: 'c' })
    expect(create.mock.calls[0]![0].model).toBe('claude-haiku-4-5')
  })

  it('attaches the image as a base64 block ahead of the context text', async () => {
    create.mockResolvedValue(textResponse('I can see the pink boxes.'))
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'k' })
    await provider.reply({
      system: 's',
      context: 'ctx',
      image: { mediaType: 'image/jpeg', base64: 'aGk=' },
    })
    expect(create.mock.calls[0]![0].messages[0].content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'aGk=' } },
      { type: 'text', text: 'ctx' },
    ])
  })

  it('joins multiple text blocks and trims', async () => {
    create.mockResolvedValue({
      content: [
        { type: 'text', text: 'First. ' },
        { type: 'text', text: 'Second.' },
      ],
      stop_reason: 'end_turn',
    })
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'k' })
    await expect(provider.reply({ system: 's', context: 'c' })).resolves.toBe('First. \nSecond.')
  })

  it('throws on an empty/refused response so the job retries → DLT, no partial reply emitted', async () => {
    create.mockResolvedValue({ content: [], stop_reason: 'refusal' })
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'k' })
    await expect(provider.reply({ system: 's', context: 'c' })).rejects.toThrow(/refusal/)
  })
})
