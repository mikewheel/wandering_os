#!/usr/bin/env npx tsx
/**
 * just list-tokens [--param /wos/tokens] [--json]
 *
 * Prints every entry on the SSM tokens allowlist — label, role, hash prefix,
 * mint date, expiry, and active/expired status. Only sha256 HASHES are stored,
 * so raw tokens can never be shown here (by design — PRD §16.8). Read-only.
 */
import { SSMClient } from '@aws-sdk/client-ssm'
import { isExpired, type TokenEntry } from '@wos/shared'
import { DEFAULT_TOKENS_PARAM, readTokenEntries } from './tokens-store.js'

export interface ListArgs {
  param: string
  json: boolean
}

export function parseArgs(argv: string[]): ListArgs {
  const result: ListArgs = { param: DEFAULT_TOKENS_PARAM, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--param') result.param = argv[++i] ?? DEFAULT_TOKENS_PARAM
    else if (arg === '--json') result.json = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

export interface TokenRow {
  label: string
  role: TokenEntry['role']
  hash: string
  createdAt: string
  expiresAt: string
  status: 'active' | 'expired'
}

export function toRows(entries: TokenEntry[], now: number): TokenRow[] {
  return entries.map((e) => ({
    label: e.label ?? '—',
    role: e.role,
    hash: e.hash.slice(0, 12),
    createdAt: e.createdAt ?? '—',
    expiresAt: e.expiresAt ?? '—',
    status: isExpired(e, now) ? 'expired' : 'active',
  }))
}

const day = (iso: string): string => (iso === '—' ? '—' : iso.slice(0, 10))

/** Fixed-width table; the machine-readable full values live behind --json. */
function renderTable(rows: TokenRow[]): string[] {
  const cols: Array<[string, (r: TokenRow) => string]> = [
    ['LABEL', (r) => r.label],
    ['ROLE', (r) => r.role],
    ['HASH', (r) => r.hash],
    ['CREATED', (r) => day(r.createdAt)],
    ['EXPIRES', (r) => day(r.expiresAt)],
    ['STATUS', (r) => r.status],
  ]
  const widths = cols.map(([head, get]) =>
    Math.max(head.length, ...rows.map((r) => get(r).length)),
  )
  const line = (cells: string[]): string =>
    cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd()
  return [line(cols.map(([head]) => head)), ...rows.map((r) => line(cols.map(([, get]) => get(r))))]
}

export interface ListDeps {
  ssm?: SSMClient
  out?: (line: string) => void
  now?: () => number
}

export async function runListTokens(argv: string[], deps: ListDeps = {}): Promise<void> {
  const args = parseArgs(argv)
  const out = deps.out ?? console.log
  const now = deps.now?.() ?? Date.now()
  const ssm = deps.ssm ?? new SSMClient({})

  const { entries, exists } = await readTokenEntries(ssm, args.param)
  const rows = toRows(entries, now)

  if (args.json) {
    out(JSON.stringify(rows, null, 2))
    return
  }

  if (!exists) {
    out(`no tokens parameter at ${args.param} — none issued yet`)
    return
  }
  if (rows.length === 0) {
    out(`${args.param} is empty — none issued`)
    return
  }

  for (const l of renderTable(rows)) out(l)
  const active = rows.filter((r) => r.status === 'active').length
  const expired = rows.length - active
  out('')
  out(`${active} active, ${expired} expired (${rows.length} total) in ${args.param}`)
}

const invokedDirectly = process.argv[1]?.endsWith('list-tokens.ts')
if (invokedDirectly) {
  runListTokens(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
