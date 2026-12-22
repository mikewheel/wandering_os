import Anthropic from '@anthropic-ai/sdk'
import { WorkloadIdentityError } from '@anthropic-ai/sdk/lib/credentials/types'
import type { Logger } from '@wos/shared'
import { IdentityTokenError, type FederationSettings } from './federation.js'
import type { SignIn } from './provider.js'

/** The Console page that lists every token exchange and the cause of each refusal. */
export const SIGN_IN_HISTORY_URL = 'https://platform.claude.com/keys/workload-identity?tab=history'

export interface SignInFailure {
  /** The step of the sign-in that failed. */
  step: 'aws-identity-token' | 'token-exchange' | 'api-request' | 'unknown'
  /** HTTP status of that step, if it got an answer. */
  status: number | null
  /** Request ID of that step: from AWS for the identity token, from Anthropic otherwise. */
  requestId: string | null
  /** What an operator should check. */
  action: string
}

const RETRIED = 'The next invocation tries again.'

/** Says which step of a failed sign-in failed and what to check for it. */
export function describeSignInFailure(err: unknown): SignInFailure {
  if (err instanceof IdentityTokenError) {
    const aws = (err.cause as { $metadata?: { httpStatusCode?: number; requestId?: string } } | undefined)
      ?.$metadata
    return {
      step: 'aws-identity-token',
      status: aws?.httpStatusCode ?? null,
      requestId: aws?.requestId ?? null,
      action:
        'AWS STS issued no identity token. Check that outbound web identity federation is enabled ' +
        'for the AWS account (IAM, Account settings) and that the policy MintAnthropicIdentityToken ' +
        'in WosBotStack allows sts:GetWebIdentityToken for this function.',
    }
  }
  if (err instanceof WorkloadIdentityError) {
    const base = { step: 'token-exchange' as const, status: err.statusCode, requestId: err.requestId }
    if (err.statusCode === 401) {
      return {
        ...base,
        action:
          'Anthropic refused the token exchange. Its answer is the same for every cause, and the ' +
          `cause of this attempt is listed at ${SIGN_IN_HISTORY_URL}. An attempt that is missing ` +
          'there means Anthropic does not know the federation rule ID. If the function has a new ' +
          'role, the subject of the rule must be the new ARN, which is the WosBotStack output ' +
          'ResponderRoleArn.',
      }
    }
    if (err.statusCode === 400) {
      return {
        ...base,
        action:
          'Anthropic rejected the exchange request, and its message names the field. Check the ' +
          'four anthropic* IDs in infra/cdk.json against the Console.',
      }
    }
    return { ...base, action: `The token exchange got no usable answer from Anthropic. ${RETRIED}` }
  }
  if (err instanceof Anthropic.APIError) {
    const base = { step: 'api-request' as const, status: err.status ?? null, requestId: err.requestID ?? null }
    if (err.status === 401 || err.status === 403) {
      return {
        ...base,
        action:
          'Anthropic issued an access token and then refused the request made with it. Check that ' +
          'the scope of the federation rule is workspace:inference and that the service account is ' +
          'a member of the workspace.',
      }
    }
    return { ...base, action: `The Anthropic API did not answer the sign-in check. ${RETRIED}` }
  }
  return {
    step: 'unknown',
    status: null,
    requestId: null,
    action: `The sign-in check failed in a way it does not recognize. ${RETRIED}`,
  }
}

/**
 * Whether `err` is a failed sign-in: STS issued no identity token, the token
 * exchange failed, or the API refused the access token.
 */
function isSignInFailure(err: unknown): boolean {
  return (
    err instanceof IdentityTokenError ||
    err instanceof WorkloadIdentityError ||
    (err instanceof Anthropic.APIError && (err.status === 401 || err.status === 403))
  )
}

/** What the gate needs from the provider. */
export interface SignInCheck {
  readonly settings: FederationSettings
  confirmSignIn(): Promise<SignIn>
}

/** Keeps a container whose sign-in to Anthropic fails from reserving reply slots. */
export interface SignInGate {
  /**
   * Resolves once this container has confirmed its sign-in. The first call
   * runs the check and logs who answered, and later calls resolve at once. A
   * failed check is logged with what to look at and thrown, and the next call
   * runs the check again.
   */
  confirm(): Promise<void>
  /**
   * Takes the error of a failed job. When the sign-in failed, it is logged as
   * a failed check is, and the next `confirm` runs the check again.
   */
  jobFailed(err: unknown): void
}

/**
 * Returns the gate the handler passes before it reads a batch.
 *
 * A reply slot is reserved before the model call, and every retry of a job
 * reserves another. Without the check, a sign-in that Anthropic refuses would
 * use up the day's slots on jobs that can never be answered.
 *
 * The SDK renews the access token during a later model call, after that job
 * has reserved its slot. When the renewal fails, or the API refuses the
 * token, that job's slot is spent, and `jobFailed` sends the next invocation,
 * usually the job's retry, through the check first.
 */
export function createSignInGate(check: SignInCheck, log: Logger): SignInGate {
  let confirmed: Promise<void> | undefined

  const logFailure = (err: unknown): void => {
    const { federationRuleId, serviceAccountId, workspaceId } = check.settings
    log.error('anthropic sign-in failed', {
      ...describeSignInFailure(err),
      federationRuleId,
      serviceAccountId,
      workspaceId,
      error: err,
    })
  }

  const runCheck = async (): Promise<void> => {
    try {
      const signIn = await check.confirmSignIn()
      log.info('anthropic sign-in confirmed', { credential: 'workload identity federation', ...signIn })
    } catch (err) {
      logFailure(err)
      throw err
    }
  }

  return {
    confirm: () =>
      (confirmed ??= runCheck().catch((err: unknown) => {
        confirmed = undefined
        throw err
      })),
    jobFailed: (err) => {
      if (!isSignInFailure(err)) return
      logFailure(err)
      confirmed = undefined
    },
  }
}
