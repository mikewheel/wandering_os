import { beforeEach, describe, expect, it } from 'vitest'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import type { TokenEntry } from '@wos/shared'
import { parseArgs, runListTokens, toRows } from '../src/list-tokens.js'

const ssmMock = mockClient(SSMClient)
const NOW = Date.parse('2026-07-05T12:00:00Z')
const now = () => NOW

const entries: TokenEntry[] = [
  { hash: 'a'.repeat(64), role: 'owner', label: 'mike', createdAt: '2026-06-01T00:00:00.000Z' },
  {
    hash: 'b'.repeat(64),
    role: 'friend',
    label: 'ana',
    createdAt: '2026-07-01T00:00:00.000Z',
    expiresAt: '2026-07-10T00:00:00.000Z', // after NOW → active
  },
  {
    hash: 'c'.repeat(64),
    role: 'friend',
    label: 'old',
    createdAt: '2026-05-01T00:00:00.000Z',
    expiresAt: '2026-06-01T00:00:00.000Z', // before NOW → expired
  },
]

beforeEach(() => {
  ssmMock.reset()
})

describe('list-tokens parseArgs', () => {
  it('defaults param, parses --param/--json, rejects unknown', () => {
    expect(parseArgs([])).toEqual({ param: '/wos/tokens', json: false })
    expect(parseArgs(['--param', '/x', '--json'])).toEqual({ param: '/x', json: true })
    expect(() => parseArgs(['--nope'])).toThrow(/unknown/)
  })
})

describe('toRows', () => {
  it('derives active/expired from expiresAt and exposes a hash prefix only', () => {
    const rows = toRows(entries, NOW)
    expect(rows[0]).toMatchObject({ label: 'mike', role: 'owner', status: 'active' })
    expect(rows[1]!.status).toBe('active')
    expect(rows[2]!.status).toBe('expired')
    expect(rows[0]!.hash).toBe('aaaaaaaaaaaa')
    expect(rows[0]!.hash).toHaveLength(12) // prefix, never the full 64-char hash
  })
})

describe('runListTokens', () => {
  it('renders a table with a summary and never prints a full hash', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: JSON.stringify(entries) } })
    const lines: string[] = []
    await runListTokens([], { ssm: new SSMClient({}), out: (l) => lines.push(l), now })

    const text = lines.join('\n')
    expect(text).toContain('LABEL')
    expect(text).toContain('mike')
    expect(text).toContain('2 active, 1 expired')
    expect(text).not.toContain('a'.repeat(64)) // full hash never shown
  })

  it('emits JSON rows under --json', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: JSON.stringify(entries) } })
    const lines: string[] = []
    await runListTokens(['--json'], { ssm: new SSMClient({}), out: (l) => lines.push(l), now })

    const rows = JSON.parse(lines.join('\n')) as Array<{ status: string }>
    expect(rows).toHaveLength(3)
    expect(rows[2]!.status).toBe('expired')
  })

  it('reports an absent parameter without throwing', async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error('nf'), { name: 'ParameterNotFound' }))
    const lines: string[] = []
    await runListTokens([], { ssm: new SSMClient({}), out: (l) => lines.push(l), now })
    expect(lines.join('\n')).toMatch(/none issued/)
  })
})
