import { beforeEach, describe, expect, it } from 'vitest'
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import { hashToken, type TokenEntry } from '@wos/shared'
import {
  DEFAULT_TOKENS_PARAM,
  appendTokenEntry,
  parseArgs,
  parseDuration,
  resolveExpiry,
  runMintToken,
} from '../src/mint-token.js'

const ssmMock = mockClient(SSMClient)

const existing: TokenEntry = { hash: 'a'.repeat(64), role: 'owner', label: 'mike' }

/** Fixed clock so createdAt/expiresAt are deterministic under test. */
const NOW = Date.parse('2026-07-05T12:00:00Z')
const now = () => NOW
const CREATED_AT = new Date(NOW).toISOString()

/** Pull the raw token out of the single "shown once" line. */
const tokenFrom = (lines: string[]): string => {
  const line = lines.find((l) => l.includes('shown once'))!
  return line.slice(line.lastIndexOf(': ') + 2)
}

beforeEach(() => {
  ssmMock.reset()
})

describe('mint-token parseArgs', () => {
  it('parses role, label, param, dry-run', () => {
    expect(parseArgs(['--role', 'friend', '--label', 'ana', '--param', '/x', '--dry-run'])).toEqual(
      { role: 'friend', label: 'ana', param: '/x', dryRun: true },
    )
  })

  it('defaults the param and requires role + label', () => {
    expect(parseArgs(['--role', 'owner', '--label', 'mike']).param).toBe(DEFAULT_TOKENS_PARAM)
    expect(() => parseArgs(['--label', 'mike'])).toThrow(/--role/)
    expect(() => parseArgs(['--role', 'admin', '--label', 'x'])).toThrow(/owner or friend/)
    expect(() => parseArgs(['--role', 'owner'])).toThrow(/--label/)
    expect(() => parseArgs(['--role', 'owner', '--label', 'x', '--nope'])).toThrow(/unknown/)
  })

  it('parses ttl/expires and rejects supplying both', () => {
    expect(parseArgs(['--role', 'friend', '--label', 'ana', '--ttl', '30d']).ttl).toBe('30d')
    expect(parseArgs(['--role', 'friend', '--label', 'ana', '--expires', '2026-08-01']).expires).toBe(
      '2026-08-01',
    )
    expect(() =>
      parseArgs(['--role', 'friend', '--label', 'ana', '--ttl', '30d', '--expires', '2026-08-01']),
    ).toThrow(/mutually exclusive/)
  })
})

describe('expiry resolution', () => {
  it('parses d/h/m durations and rejects junk', () => {
    expect(parseDuration('30d')).toBe(30 * 86_400_000)
    expect(parseDuration('12h')).toBe(12 * 3_600_000)
    expect(parseDuration('90m')).toBe(90 * 60_000)
    expect(() => parseDuration('30x')).toThrow(/30d, 12h, or 90m/)
    expect(() => parseDuration('0d')).toThrow(/greater than zero/)
  })

  it('turns --ttl into an absolute ISO expiry from now', () => {
    expect(resolveExpiry({ role: 'friend', label: 'ana', param: '/x', dryRun: false, ttl: '1d' }, NOW)).toBe(
      new Date(NOW + 86_400_000).toISOString(),
    )
  })

  it('normalizes --expires and rejects an unparseable date', () => {
    expect(
      resolveExpiry({ role: 'friend', label: 'ana', param: '/x', dryRun: false, expires: '2026-08-01' }, NOW),
    ).toBe(new Date('2026-08-01').toISOString())
    expect(() =>
      resolveExpiry({ role: 'friend', label: 'ana', param: '/x', dryRun: false, expires: 'nope' }, NOW),
    ).toThrow(/ISO 8601/)
  })

  it('is undefined when neither is given', () => {
    expect(resolveExpiry({ role: 'owner', label: 'mike', param: '/x', dryRun: false }, NOW)).toBeUndefined()
  })
})

describe('appendTokenEntry — SSM read-modify-write (PRD §16.8)', () => {
  it('appends to the existing entry list and overwrites without changing the type', async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolves({ Parameter: { Value: JSON.stringify([existing]) } })
    ssmMock.on(PutParameterCommand).resolves({})

    const entry: TokenEntry = { hash: 'b'.repeat(64), role: 'friend', label: 'ana' }
    const entries = await appendTokenEntry(new SSMClient({}), '/wos/tokens', entry)

    expect(entries).toEqual([existing, entry])
    const get = ssmMock.commandCalls(GetParameterCommand)[0]!.args[0].input
    expect(get).toEqual({ Name: '/wos/tokens', WithDecryption: true })
    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    expect(put.Name).toBe('/wos/tokens')
    expect(put.Overwrite).toBe(true)
    expect(put.Type).toBeUndefined() // type is immutable on overwrite
    expect(JSON.parse(put.Value!)).toEqual([existing, entry])
  })

  it('creates the parameter as SecureString when missing', async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error('not found'), { name: 'ParameterNotFound' }))
    ssmMock.on(PutParameterCommand).resolves({})

    const entry: TokenEntry = { hash: 'c'.repeat(64), role: 'owner', label: 'mike' }
    const entries = await appendTokenEntry(new SSMClient({}), '/wos/tokens', entry)

    expect(entries).toEqual([entry])
    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    expect(put.Type).toBe('SecureString')
    expect(put.Overwrite).toBe(false)
    expect(JSON.parse(put.Value!)).toEqual([entry])
  })

  it('propagates other SSM failures', async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
    await expect(
      appendTokenEntry(new SSMClient({}), '/wos/tokens', existing),
    ).rejects.toThrow(/denied/)
  })
})

describe('runMintToken', () => {
  it('prints the raw token exactly once and stores only its sha256 hash', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '[]' } })
    ssmMock.on(PutParameterCommand).resolves({})

    const lines: string[] = []
    await runMintToken(['--role', 'friend', '--label', 'ana'], {
      ssm: new SSMClient({}),
      out: (l) => lines.push(l),
      now,
    })

    const token = tokenFrom(lines)
    expect(Buffer.from(token, 'base64url')).toHaveLength(32)
    expect(lines.filter((l) => l.includes(token))).toHaveLength(1) // printed ONCE

    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    const stored = JSON.parse(put.Value!) as TokenEntry[]
    expect(stored).toEqual([
      { hash: hashToken(token), role: 'friend', label: 'ana', createdAt: CREATED_AT },
    ])
    expect(put.Value).not.toContain(token) // never persist the raw token
  })

  it('stores an expiresAt when --ttl is given', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '[]' } })
    ssmMock.on(PutParameterCommand).resolves({})

    const lines: string[] = []
    await runMintToken(['--role', 'friend', '--label', 'ana', '--ttl', '30d'], {
      ssm: new SSMClient({}),
      out: (l) => lines.push(l),
      now,
    })

    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    const stored = JSON.parse(put.Value!) as TokenEntry[]
    expect(stored[0]!.expiresAt).toBe(new Date(NOW + 30 * 86_400_000).toISOString())
    expect(lines.some((l) => l.includes('expires'))).toBe(true)
  })

  it('dry-run prints the would-be entry and never touches SSM', async () => {
    const lines: string[] = []
    await runMintToken(['--role', 'owner', '--label', 'mike', '--dry-run'], {
      ssm: new SSMClient({}),
      out: (l) => lines.push(l),
      now,
    })

    expect(ssmMock.calls()).toHaveLength(0)
    const token = tokenFrom(lines)
    const entryLine = lines.find((l) => l.startsWith('entry for'))!
    const entry = JSON.parse(entryLine.slice(entryLine.indexOf('{'))) as TokenEntry
    expect(entry).toEqual({ hash: hashToken(token), role: 'owner', label: 'mike', createdAt: CREATED_AT })
  })
})
