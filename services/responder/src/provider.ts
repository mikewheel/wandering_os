import Anthropic from '@anthropic-ai/sdk'
import type { ReplyImage } from './images.js'

/**
 * Current Sonnet model id, verified 2026-07-02 against
 * https://platform.claude.com/docs/en/about-claude/models/overview.md
 * (the PRD §8.1 sketch predates Sonnet 5; `claude-sonnet-4-6` is now
 * previous-gen). Override per-deploy via WOS_MODEL — e.g. `claude-haiku-4-5`
 * if cost ever matters (PRD §8.2).
 */
export const DEFAULT_MODEL = 'claude-sonnet-5'

export interface ReplyRequest {
  system: string
  context: string
  image?: ReplyImage
}

/** The ~20-line seam that keeps Bedrock swappable and lets tests mock the model. */
export interface ReplyProvider {
  reply(request: ReplyRequest): Promise<string>
}

export function createAnthropicProvider(
  env: Record<string, string | undefined> = process.env,
): ReplyProvider {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY })
  const model = env.WOS_MODEL ?? DEFAULT_MODEL
  return {
    async reply({ system, context, image }) {
      const content: Anthropic.ContentBlockParam[] = []
      if (image) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: image.mediaType, data: image.base64 },
        })
      }
      content.push({ type: 'text', text: context })
      const response = await client.messages.create({
        model,
        max_tokens: 600,
        // Sonnet 5 runs ADAPTIVE thinking when `thinking` is omitted, and
        // thinking tokens count toward max_tokens — so a thinking-heavy turn
        // can spend the whole 600-token budget before any visible text,
        // making us throw below and burn a daily-cap retry per attempt.
        // This is a short 2–5 sentence reply; disable thinking explicitly
        // ("pass {type: "disabled"} to turn it off … lowest latency"), per
        // https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking.md
        // (verified 2026-07-06). Also valid on the WOS_MODEL haiku fallback.
        thinking: { type: 'disabled' },
        system,
        messages: [{ role: 'user', content }],
      })
      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (!text) throw new Error(`model returned no text (stop_reason=${response.stop_reason})`)
      return text
    },
  }
}
