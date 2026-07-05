/**
 * Read/write helpers for the SSM tokens allowlist (`/wos/tokens`, a SecureString
 * JSON array of `{hash, role, label, createdAt?, expiresAt?}` — PRD §16.8).
 * Shared by mint-token / list-tokens / revoke-token so the SSM contract lives in
 * one place. These run at operator cadence (mint/list/revoke), never on the hot
 * auth path — the λs read the parameter through their own 5-min cache.
 */
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import type { TokenEntry } from '@wos/shared'

export const DEFAULT_TOKENS_PARAM = '/wos/tokens'

/**
 * Fetch and parse the allowlist. `exists` is false when the parameter has never
 * been created (a first mint), distinguished from an empty-but-present array so
 * callers know whether to create (with Type) or overwrite.
 */
export async function readTokenEntries(
  ssm: SSMClient,
  param: string,
): Promise<{ entries: TokenEntry[]; exists: boolean }> {
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: param, WithDecryption: true }))
    const parsed = JSON.parse(result.Parameter?.Value ?? '[]')
    if (!Array.isArray(parsed)) throw new Error(`${param} does not contain a JSON array`)
    return { entries: parsed as TokenEntry[], exists: true }
  } catch (err) {
    if ((err as { name?: string }).name === 'ParameterNotFound') return { entries: [], exists: false }
    throw err
  }
}

/**
 * Persist the allowlist. `create` mints the parameter as a SecureString;
 * otherwise it overwrites in place (PutParameter must not pass Type on an
 * existing parameter).
 */
export async function writeTokenEntries(
  ssm: SSMClient,
  param: string,
  entries: TokenEntry[],
  opts: { create: boolean },
): Promise<void> {
  await ssm.send(
    new PutParameterCommand({
      Name: param,
      Value: JSON.stringify(entries),
      Overwrite: !opts.create,
      ...(opts.create ? { Type: 'SecureString' as const } : {}),
    }),
  )
}
