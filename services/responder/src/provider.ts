import Anthropic from '@anthropic-ai/sdk'
import { oidcFederationProvider } from '@anthropic-ai/sdk/lib/credentials/oidc-federation'
import { STSClient } from '@aws-sdk/client-sts'
import {
  ANTHROPIC_API_URL,
  TOKEN_EXCHANGE_TIMEOUT_MS,
  createIdentityTokenProvider,
  federationSettingsFromEnv,
  fetchWithTimeout,
  type FederationSettings,
} from './federation.js'
import type { ReplyImage } from './images.js'

/**
 * Current Sonnet model id, verified 2026-07-02 against
 * https://platform.claude.com/docs/en/about-claude/models/overview.md
 * (matches the PRD §8.1 step-3 spec; `claude-sonnet-4-6` is now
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

/** Longest wait for each attempt of the request that confirms the sign-in. */
export const SIGN_IN_CHECK_TIMEOUT_MS = 10_000

/** Who answered the request that confirmed the sign-in. */
export interface SignIn {
  federationRuleId: string
  serviceAccountId: string | null
  /** The organization and workspace that served the request, from its response headers. */
  organizationId: string | null
  workspaceId: string | null
  requestId: string | null
}

export interface AnthropicProvider extends ReplyProvider {
  /** The IDs the provider signs in with. */
  readonly settings: FederationSettings
  /**
   * Lists one model, which costs nothing, through the client that makes the
   * model calls. An answer proves the whole sign-in: AWS issued an identity
   * token, Anthropic exchanged it, and the API accepts the access token. The
   * access token stays in the client for the requests that follow.
   */
  confirmSignIn(): Promise<SignIn>
}

/** What the provider reaches the outside world through. Tests replace both. */
export interface AnthropicProviderDeps {
  /** Issues the AWS identity token. Defaults to an STS client in the function's region. */
  sts?: STSClient
  /** Carries the token exchange and the API requests. Defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/**
 * The provider signs in through workload identity federation and holds no API
 * key. Before the first request, and again whenever its access token has
 * expired, the SDK asks AWS STS for a JWT that names the function's role and
 * exchanges it at Anthropic for an access token.
 *
 * Throws when a required ID is missing from `env`.
 */
export function createAnthropicProvider(
  env: Record<string, string | undefined> = process.env,
  deps: AnthropicProviderDeps = {},
): AnthropicProvider {
  const settings = federationSettingsFromEnv(env)
  const sts = deps.sts ?? new STSClient({ region: env.AWS_REGION })
  const client = new Anthropic({
    // Named here so that an ANTHROPIC_BASE_URL in the environment cannot send
    // the access token to another host than the one that issued it.
    baseURL: ANTHROPIC_API_URL,
    credentials: oidcFederationProvider({
      ...settings,
      identityTokenProvider: createIdentityTokenProvider(sts),
      baseURL: ANTHROPIC_API_URL,
      fetch: fetchWithTimeout(TOKEN_EXCHANGE_TIMEOUT_MS, deps.fetch),
    }),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  })
  const model = env.WOS_MODEL ?? DEFAULT_MODEL
  return {
    settings,
    async confirmSignIn() {
      const { response, request_id } = await client.models
        .list({ limit: 1 }, { timeout: SIGN_IN_CHECK_TIMEOUT_MS })
        .withResponse()
      return {
        federationRuleId: settings.federationRuleId,
        serviceAccountId: settings.serviceAccountId ?? null,
        organizationId: response.headers.get('anthropic-organization-id'),
        workspaceId: response.headers.get('anthropic-workspace-id'),
        requestId: request_id ?? null,
      }
    },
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
