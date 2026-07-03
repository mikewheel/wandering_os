#!/usr/bin/env npx tsx
/**
 * just mint-token --role owner|friend --label mike [--param /wos/tokens] [--dry-run]
 *
 * Mints a 32-byte bearer token (PRD §16.8) and appends `{hash, role, label}`
 * to the SSM tokens parameter (JSON array, SecureString — the shape
 * services/api/src/auth.ts reads). The raw token is printed exactly ONCE and
 * never stored or logged anywhere else; only its sha256 hash persists.
 */
import {
  GetParameterCommand,
  PutParameterCommand,
  SSMClient,
} from '@aws-sdk/client-ssm'
import { hashToken, mintToken, type TokenEntry } from '@wos/shared'

export const DEFAULT_TOKENS_PARAM = '/wos/tokens'

export interface MintArgs {
  role: TokenEntry['role']
  label: string
  param: string
  dryRun: boolean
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
    else if (arg === '--dry-run') result.dryRun = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (result.role === undefined) throw new Error('--role owner|friend is required')
  if (result.label === undefined || result.label === '') throw new Error('--label is required')
  return result as MintArgs
}

/**
 * Read-modify-write of the SSM tokens parameter. Creates the parameter
 * (SecureString) when missing; otherwise appends and overwrites in place —
 * PutParameter must not pass Type on an existing parameter.
 */
export async function appendTokenEntry(
  ssm: SSMClient,
  param: string,
  entry: TokenEntry,
): Promise<TokenEntry[]> {
  let existing: TokenEntry[] | undefined
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: param, WithDecryption: true }))
    existing = JSON.parse(result.Parameter?.Value ?? '[]') as TokenEntry[]
    if (!Array.isArray(existing)) throw new Error(`${param} does not contain a JSON array`)
  } catch (err) {
    if ((err as { name?: string }).name !== 'ParameterNotFound') throw err
  }
  const entries = [...(existing ?? []), entry]
  await ssm.send(
    new PutParameterCommand({
      Name: param,
      Value: JSON.stringify(entries),
      Overwrite: existing !== undefined,
      ...(existing === undefined ? { Type: 'SecureString' as const } : {}),
    }),
  )
  return entries
}

export interface MintDeps {
  ssm?: SSMClient
  out?: (line: string) => void
}

export async function runMintToken(argv: string[], deps: MintDeps = {}): Promise<void> {
  const args = parseArgs(argv)
  const out = deps.out ?? console.log
  const token = mintToken()
  const entry: TokenEntry = { hash: hashToken(token), role: args.role, label: args.label }

  if (args.dryRun) {
    out(`token (dry run — NOT stored, shown once): ${token}`)
    out(`entry for ${args.param}: ${JSON.stringify(entry)}`)
    return
  }

  const ssm = deps.ssm ?? new SSMClient({})
  const entries = await appendTokenEntry(ssm, args.param, entry)
  out(`token (shown once — store it now): ${token}`)
  out(`appended ${args.role} token '${args.label}' to ${args.param} (${entries.length} entries)`)
}

const invokedDirectly = process.argv[1]?.endsWith('mint-token.ts')
if (invokedDirectly) {
  runMintToken(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
