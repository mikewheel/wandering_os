import { GetWebIdentityTokenCommand, type STSClient } from '@aws-sdk/client-sts'

/**
 * The Anthropic API origin. It is the audience of the AWS identity token, the
 * host of the token exchange and the host of every model request.
 */
export const ANTHROPIC_API_URL = 'https://api.anthropic.com'

/**
 * Lifetime of an AWS identity token. An exchange presents the token within
 * seconds of issue, and the responder role's policy allows at most this.
 */
export const IDENTITY_TOKEN_SECONDS = 300

/** Longest wait for AWS STS to issue an identity token. */
export const IDENTITY_TOKEN_TIMEOUT_MS = 10_000

/** Longest wait for Anthropic to answer a token exchange. */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000

/** What a token exchange names besides the identity token itself. */
export interface FederationSettings {
  /** The Anthropic rule that says which AWS role may sign in, and as what. */
  federationRuleId: string
  organizationId: string
  /** The service account the rule signs the role in as. */
  serviceAccountId?: string
  /** The workspace that is billed. Required when the rule covers more than one. */
  workspaceId?: string
}

const REQUIRED = ['ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID'] as const

/**
 * Reads the IDs of the federation rule and its targets. They identify
 * resources and grant nothing, so they are plain environment variables.
 */
export function federationSettingsFromEnv(env: Record<string, string | undefined>): FederationSettings {
  const missing = REQUIRED.filter((name) => !env[name])
  if (missing.length > 0) {
    throw new Error(
      `${missing.join(' and ')} must be set: the responder signs in to Anthropic through ` +
        'workload identity federation and has no API key to use instead',
    )
  }
  return {
    federationRuleId: env.ANTHROPIC_FEDERATION_RULE_ID!,
    organizationId: env.ANTHROPIC_ORGANIZATION_ID!,
    ...(env.ANTHROPIC_SERVICE_ACCOUNT_ID ? { serviceAccountId: env.ANTHROPIC_SERVICE_ACCOUNT_ID } : {}),
    ...(env.ANTHROPIC_WORKSPACE_ID ? { workspaceId: env.ANTHROPIC_WORKSPACE_ID } : {}),
  }
}

/** AWS STS issued no identity token, so there was nothing to exchange. */
export class IdentityTokenError extends Error {
  override name = 'IdentityTokenError'
}

const describeError = (err: unknown): string =>
  err instanceof Error ? `${err.name}: ${err.message}` : String(err)

/**
 * Returns a function that asks AWS STS for a signed JWT naming the function's
 * role, which Anthropic exchanges for an access token.
 *
 * Every call asks STS again. Anthropic accepts a token once, so a token that
 * was kept and presented a second time would be refused.
 *
 * `sts` must be a regional client: the global STS endpoint does not have
 * `GetWebIdentityToken`.
 */
export function createIdentityTokenProvider(
  sts: STSClient,
  timeoutMs: number = IDENTITY_TOKEN_TIMEOUT_MS,
): () => Promise<string> {
  return async () => {
    const timeout = AbortSignal.timeout(timeoutMs)
    let token: string | undefined
    try {
      const issued = await sts.send(
        new GetWebIdentityTokenCommand({
          Audience: [ANTHROPIC_API_URL],
          SigningAlgorithm: 'RS256',
          DurationSeconds: IDENTITY_TOKEN_SECONDS,
        }),
        { abortSignal: timeout },
      )
      token = issued.WebIdentityToken
    } catch (err) {
      const reason = timeout.aborted ? `no answer within ${timeoutMs} ms` : describeError(err)
      throw new IdentityTokenError(`AWS STS did not issue an identity token: ${reason}`, { cause: err })
    }
    if (!token) throw new IdentityTokenError('AWS STS answered GetWebIdentityToken without a token')
    return token
  }
}

/**
 * Wraps `fetch` so that a request with no answer is aborted after `timeoutMs`.
 * The SDK sends the token exchange through the `fetch` it is given and sets no
 * timeout on it.
 */
export function fetchWithTimeout(timeoutMs: number, fetchFn: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    return fetchFn(input, { ...init, signal })
  }
}
