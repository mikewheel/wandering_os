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
    // Exact-match on the WHOLE request object: a silent SDK/model default
    // regression (params added or dropped) must fail this test.
    expect(create).toHaveBeenCalledWith({
      model: DEFAULT_MODEL,
      max_tokens: 600,
      thinking: { type: 'disabled' },
      system: 'You are the traveling companion…',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Trip: …' }] }],
    })
  })

  it('explicitly disables thinking — sonnet-5 defaults to adaptive, and thinking tokens count toward max_tokens 600, which can truncate visible text to nothing', async () => {
    create.mockResolvedValue(textResponse('ok'))
    const provider = createAnthropicProvider({ ANTHROPIC_API_KEY: 'k' })
    await provider.reply({ system: 's', context: 'c' })

    const request = create.mock.calls[0]![0]
    // The load-bearing trio: model, output budget, thinking OFF.
    expect(request.model).toBe(DEFAULT_MODEL)
    expect(request.max_tokens).toBe(600)
    expect(request.thinking).toEqual({ type: 'disabled' })
    // Deterministic call shape: no sampling params, no thinking budget —
    // API version 2026-10-21 rejects temperature/top_p/top_k on every model,
    // and sonnet-5 rejects budget_tokens.
    expect(request).not.toHaveProperty('temperature')
    expect(request).not.toHaveProperty('top_p')
    expect(request).not.toHaveProperty('top_k')
    expect(request.thinking).not.toHaveProperty('budget_tokens')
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
