#!/usr/bin/env npx tsx
/**
 * just revoke-token (--label <label> | --hash <prefix>) [--param /wos/tokens]
 *                   [--dry-run] [--force]
 *
 * Removes matching entries from the SSM tokens allowlist. Only hashes are stored,
 * so revocation = deleting the hash so the token stops verifying (takes effect
 * within the λ's 5-min cache, PRD §16.8). Match by exact --label (copy it from
 * `just list-tokens`) or by --hash prefix. Refuses to remove the last owner entry
 * without --force so you can't lock yourself out of /v1/produce.
 */
import { SSMClient } from '@aws-sdk/client-ssm'
import type { TokenEntry } from '@wos/shared'
import { DEFAULT_TOKENS_PARAM, readTokenEntries, writeTokenEntries } from './tokens-store.js'

export interface RevokeArgs {
  param: string
  label?: string
  hash?: string
  dryRun: boolean
  force: boolean
}

export function parseArgs(argv: string[]): RevokeArgs {
  const result: RevokeArgs = { param: DEFAULT_TOKENS_PARAM, dryRun: false, force: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--param') result.param = argv[++i] ?? DEFAULT_TOKENS_PARAM
    else if (arg === '--label') result.label = argv[++i]
    else if (arg === '--hash') result.hash = argv[++i]
    else if (arg === '--dry-run') result.dryRun = true
    else if (arg === '--force') result.force = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if ((result.label === undefined) === (result.hash === undefined)) {
    throw new Error('exactly one of --label or --hash is required')
  }
  return result
}

/** Predicate + human description for the chosen selector. */
export function selectorFor(args: RevokeArgs): { match: (e: TokenEntry) => boolean; desc: string } {
  if (args.label !== undefined) {
    return { match: (e) => e.label === args.label, desc: `--label '${args.label}'` }
  }
  const prefix = args.hash!.toLowerCase()
  return { match: (e) => e.hash.toLowerCase().startsWith(prefix), desc: `--hash '${args.hash}'` }
}

export interface RevokeDeps {
  ssm?: SSMClient
  out?: (line: string) => void
}

export async function runRevokeToken(argv: string[], deps: RevokeDeps = {}): Promise<void> {
  const args = parseArgs(argv)
  const out = deps.out ?? console.log
  const ssm = deps.ssm ?? new SSMClient({})

  const { entries, exists } = await readTokenEntries(ssm, args.param)
  if (!exists) throw new Error(`no tokens parameter at ${args.param} — nothing to revoke`)

  const { match, desc } = selectorFor(args)
  const removed = entries.filter(match)
  const keep = entries.filter((e) => !match(e))
  if (removed.length === 0) throw new Error(`no entry matched ${desc}`)

  const removingOwners = removed.some((e) => e.role === 'owner')
  const ownersLeft = keep.some((e) => e.role === 'owner')
  if (removingOwners && !ownersLeft && !args.force) {
    throw new Error(
      `refusing to remove the last owner token (would lock out /v1/produce) — pass --force to override`,
    )
  }

  const summary = removed
    .map((e) => `${e.role} '${e.label ?? '—'}' (${e.hash.slice(0, 12)})`)
    .join(', ')

  if (args.dryRun) {
    out(`dry run — would revoke ${removed.length}: ${summary}`)
    out(`would leave ${keep.length} entries in ${args.param}`)
    return
  }

  await writeTokenEntries(ssm, args.param, keep, { create: false })
  out(`revoked ${removed.length}: ${summary}`)
  out(`${keep.length} entries remain in ${args.param}`)
}

const invokedDirectly = process.argv[1]?.endsWith('revoke-token.ts')
if (invokedDirectly) {
  runRevokeToken(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
