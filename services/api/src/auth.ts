import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import type { TokenEntry } from '@wos/shared'

const CACHE_MS = 5 * 60 * 1000

let cached: { entries: TokenEntry[]; at: number } | undefined

/**
 * Token entries live in SSM `/wos/tokens` as a JSON `TokenEntry[]` —
 * `[{hash, role, label?, createdAt?, expiresAt?}]`, see services/shared
 * tokens.ts. `WOS_TOKENS` env overrides for local dev. Cached for five
 * minutes per container.
 */
export async function loadTokensFromSsm(
  ssm: SSMClient = new SSMClient({}),
  paramName: string = process.env.WOS_TOKENS_PARAM ?? '/wos/tokens',
): Promise<TokenEntry[]> {
  const inline = process.env.WOS_TOKENS
  if (inline) return JSON.parse(inline) as TokenEntry[]
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.entries
  const result = await ssm.send(
    new GetParameterCommand({ Name: paramName, WithDecryption: true }),
  )
  const entries = JSON.parse(result.Parameter?.Value ?? '[]') as TokenEntry[]
  cached = { entries, at: Date.now() }
  return entries
}

export function resetTokenCache(): void {
  cached = undefined
}
