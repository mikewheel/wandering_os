import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'

const CACHE_MS = 5 * 60 * 1000

let defaultClient: SecretsManagerClient | undefined
const cache = new Map<string, { value: string; at: number }>()

/**
 * λ env vars carry secret ARNs, never secret values: CFN dynamic references
 * ({{resolve:secretsmanager:…}}) only re-resolve when the Environment
 * property changes, which stranded MCP + the publishers on the AuraSecret
 * placeholder through several deploys (2026-07-05). Services resolve the ARN
 * here at cold start instead; cached five minutes per container, same as
 * loadTokensFromSsm.
 */
export async function resolveSecretString(
  arn: string,
  client?: SecretsManagerClient,
): Promise<string> {
  const hit = cache.get(arn)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const sm = client ?? (defaultClient ??= new SecretsManagerClient({}))
  const result = await sm.send(new GetSecretValueCommand({ SecretId: arn }))
  if (result.SecretString === undefined) {
    throw new Error(`secret ${arn} has no SecretString (binary secrets are not supported)`)
  }
  cache.set(arn, { value: result.SecretString, at: Date.now() })
  return result.SecretString
}

/** JSON secrets: ARN env var → which key of the secret fills which value var. */
const JSON_SECRET_ENV: Record<string, Record<string, string>> = {
  WOS_KAFKA_SECRET_ARN: { username: 'WOS_KAFKA_API_KEY', password: 'WOS_KAFKA_API_SECRET' },
  WOS_GRAPH_SECRET_ARN: {
    uri: 'WOS_GRAPH_URI',
    username: 'WOS_GRAPH_USER',
    password: 'WOS_GRAPH_PASSWORD',
  },
}

/** Raw-string secrets: ARN env var → the value var it fills. */
const STRING_SECRET_ENV: Record<string, string> = {
  WOS_ORIGIN_VERIFY_SECRET_ARN: 'WOS_ORIGIN_VERIFY',
  WOS_ANTHROPIC_SECRET_ARN: 'ANTHROPIC_API_KEY',
  WOS_OWNER_TOKEN_SECRET_ARN: 'WOS_OWNER_TOKEN',
}

/**
 * Materialize every WOS_*_SECRET_ARN env var into the plain value vars the
 * config-from-env readers already understand (WOS_GRAPH_URI, WOS_KAFKA_API_KEY,
 * ANTHROPIC_API_KEY, …). Inline values win — local dev and tests keep setting
 * the value vars directly, mirroring the WOS_TOKENS override in auth. Returns
 * a copy; the input env is never mutated.
 */
export async function resolveSecretEnv(
  env: Record<string, string | undefined> = process.env,
  client?: SecretsManagerClient,
): Promise<Record<string, string | undefined>> {
  const out = { ...env }
  for (const [arnVar, keyToVar] of Object.entries(JSON_SECRET_ENV)) {
    const arn = env[arnVar]
    if (!arn) continue
    if (Object.values(keyToVar).every((valueVar) => out[valueVar] !== undefined)) continue
    const parsed = JSON.parse(await resolveSecretString(arn, client)) as Record<string, unknown>
    for (const [key, valueVar] of Object.entries(keyToVar)) {
      if (out[valueVar] === undefined && typeof parsed[key] === 'string') {
        out[valueVar] = parsed[key]
      }
    }
  }
  for (const [arnVar, valueVar] of Object.entries(STRING_SECRET_ENV)) {
    const arn = env[arnVar]
    if (!arn || out[valueVar] !== undefined) continue
    out[valueVar] = await resolveSecretString(arn, client)
  }
  return out
}

export function resetSecretCache(): void {
  cache.clear()
  defaultClient = undefined
}
