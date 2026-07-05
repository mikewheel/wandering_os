#!/usr/bin/env npx tsx
/**
 * just mint-token --role owner|friend --label mike [--ttl 30d | --expires <iso>]
 *                 [--param /wos/tokens] [--dry-run]
 *
 * Mints a 32-byte bearer token (PRD §16.8) and appends
 * `{hash, role, label, createdAt, expiresAt?}` to the SSM tokens parameter
 * (JSON array, SecureString — the shape services/api/src/auth.ts reads). The raw
 * token is printed exactly ONCE and never stored or logged anywhere else; only
 * its sha256 hash persists. `--ttl`/`--expires` set an optional expiry after
 * which verifyToken ignores the entry (revoke early with `just revoke-token`).
 */
import { SSMClient } from '@aws-sdk/client-ssm'
import { hashToken, mintToken, type TokenEntry } from '@wos/shared'
import {
  DEFAULT_TOKENS_PARAM,
  readTokenEntries,
  writeTokenEntries,
} from './tokens-store.js'

export { DEFAULT_TOKENS_PARAM } from './tokens-store.js'

export interface MintArgs {
  role: TokenEntry['role']
  label: string
  param: string
  dryRun: boolean
  /** relative expiry, e.g. `30d`, `12h`, `90m`; mutually exclusive with `expires` */
  ttl?: string
  /** absolute expiry as an ISO 8601 date; mutually exclusive with `ttl` */
  expires?: string
}

export function parseArgs(argv: string[]): MintArgs {
  const result: Partial<MintArgs> & { param: string; dryRun: boolean } = {
    param: DEFAULT_TOKENS_PARAM,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--role') {
      const role = argv[++i]
      if (role !== 'owner' && role !== 'friend') {
        throw new Error(`--role must be owner or friend (got ${role ?? 'nothing'})`)
      }
      result.role = role
    } else if (arg === '--label') result.label = argv[++i]
    else if (arg === '--param') result.param = argv[++i] ?? DEFAULT_TOKENS_PARAM
    else if (arg === '--ttl') result.ttl = argv[++i]
    else if (arg === '--expires') result.expires = argv[++i]
    else if (arg === '--dry-run') result.dryRun = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (result.role === undefined) throw new Error('--role owner|friend is required')
  if (result.label === undefined || result.label === '') throw new Error('--label is required')
  if (result.ttl !== undefined && result.expires !== undefined) {
    throw new Error('--ttl and --expires are mutually exclusive')
  }
  return result as MintArgs
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000 }

/** Parse a `30d` / `12h` / `90m` duration to milliseconds. */
export function parseDuration(ttl: string): number {
  const match = ttl.trim().match(/^(\d+)\s*([dhm])$/i)
  if (!match) throw new Error(`--ttl must look like 30d, 12h, or 90m (got ${ttl})`)
  const n = Number(match[1])
  if (n === 0) throw new Error('--ttl must be greater than zero')
  return n * UNIT_MS[match[2]!.toLowerCase()]!
}

/** Resolve the optional ISO 8601 expiry from `--ttl` / `--expires`, or undefined. */
export function resolveExpiry(args: MintArgs, now: number): string | undefined {
  if (args.expires !== undefined) {
    const at = Date.parse(args.expires)
    if (Number.isNaN(at)) throw new Error(`--expires must be an ISO 8601 date (got ${args.expires})`)
    return new Date(at).toISOString()
  }
  if (args.ttl !== undefined) return new Date(now + parseDuration(args.ttl)).toISOString()
  return undefined
}

/** Append one entry to the allowlist, creating the SecureString parameter if missing. */
export async function appendTokenEntry(
  ssm: SSMClient,
  param: string,
  entry: TokenEntry,
): Promise<TokenEntry[]> {
  const { entries, exists } = await readTokenEntries(ssm, param)
  const next = [...entries, entry]
  await writeTokenEntries(ssm, param, next, { create: !exists })
  return next
}

export interface MintDeps {
  ssm?: SSMClient
  out?: (line: string) => void
  now?: () => number
}

export async function runMintToken(argv: string[], deps: MintDeps = {}): Promise<void> {
  const args = parseArgs(argv)
  const out = deps.out ?? console.log
  const now = deps.now?.() ?? Date.now()
  const token = mintToken()
  const expiresAt = resolveExpiry(args, now)
  const entry: TokenEntry = {
    hash: hashToken(token),
    role: args.role,
    label: args.label,
    createdAt: new Date(now).toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
  }

  if (args.dryRun) {
    out(`token (dry run — NOT stored, shown once): ${token}`)
    out(`entry for ${args.param}: ${JSON.stringify(entry)}`)
    return
  }

  const ssm = deps.ssm ?? new SSMClient({})
  const entries = await appendTokenEntry(ssm, args.param, entry)
  out(`token (shown once — store it now): ${token}`)
  const expiryNote = expiresAt ? `, expires ${expiresAt}` : ''
  out(`appended ${args.role} token '${args.label}'${expiryNote} to ${args.param} (${entries.length} entries)`)
}

const invokedDirectly = process.argv[1]?.endsWith('mint-token.ts')
if (invokedDirectly) {
  runMintToken(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
