import { beforeEach, describe, expect, it } from 'vitest'
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { mockClient } from 'aws-sdk-client-mock'
import type { TokenEntry } from '@wos/shared'
import { parseArgs, runRevokeToken } from '../src/revoke-token.js'

const ssmMock = mockClient(SSMClient)

const entries: TokenEntry[] = [
  { hash: 'a'.repeat(64), role: 'owner', label: 'mike' },
  { hash: 'b'.repeat(64), role: 'friend', label: 'ana' },
  { hash: 'c'.repeat(64), role: 'friend', label: 'ana' }, // duplicate label on purpose
]

const withEntries = (e: TokenEntry[]): void => {
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: JSON.stringify(e) } })
  ssmMock.on(PutParameterCommand).resolves({})
}

beforeEach(() => {
  ssmMock.reset()
})

describe('revoke-token parseArgs', () => {
  it('requires exactly one selector', () => {
    expect(() => parseArgs([])).toThrow(/exactly one/)
    expect(() => parseArgs(['--label', 'x', '--hash', 'y'])).toThrow(/exactly one/)
    expect(parseArgs(['--label', 'ana'])).toMatchObject({ label: 'ana' })
    expect(parseArgs(['--hash', 'bb'])).toMatchObject({ hash: 'bb' })
  })
})

describe('runRevokeToken', () => {
  it('removes every entry with a matching label and overwrites in place', async () => {
    withEntries(entries)
    const lines: string[] = []
    await runRevokeToken(['--label', 'ana'], { ssm: new SSMClient({}), out: (l) => lines.push(l) })

    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    const kept = JSON.parse(put.Value!) as TokenEntry[]
    expect(kept.map((e) => e.label)).toEqual(['mike'])
    expect(put.Overwrite).toBe(true)
    expect(put.Type).toBeUndefined() // never re-Type an existing parameter
    expect(lines.join('\n')).toMatch(/revoked 2/)
  })

  it('removes by hash prefix', async () => {
    withEntries(entries)
    await runRevokeToken(['--hash', 'bbbb'], { ssm: new SSMClient({}), out: () => {} })

    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    const kept = JSON.parse(put.Value!) as TokenEntry[]
    expect(kept.map((e) => e.label)).toEqual(['mike', 'ana'])
  })

  it('throws when nothing matches and never writes', async () => {
    withEntries(entries)
    await expect(
      runRevokeToken(['--label', 'ghost'], { ssm: new SSMClient({}), out: () => {} }),
    ).rejects.toThrow(/no entry matched/)
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0)
  })

  it('refuses to remove the last owner without --force', async () => {
    withEntries(entries)
    await expect(
      runRevokeToken(['--label', 'mike'], { ssm: new SSMClient({}), out: () => {} }),
    ).rejects.toThrow(/last owner/)
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0)
  })

  it('removes the last owner when --force is given', async () => {
    withEntries(entries)
    await runRevokeToken(['--label', 'mike', '--force'], { ssm: new SSMClient({}), out: () => {} })

    const put = ssmMock.commandCalls(PutParameterCommand)[0]!.args[0].input
    const kept = JSON.parse(put.Value!) as TokenEntry[]
    expect(kept.some((e) => e.role === 'owner')).toBe(false)
  })

  it('dry-run reports the removal without writing', async () => {
    withEntries(entries)
    const lines: string[] = []
    await runRevokeToken(['--label', 'ana', '--dry-run'], {
      ssm: new SSMClient({}),
      out: (l) => lines.push(l),
    })
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0)
    expect(lines.join('\n')).toMatch(/would revoke 2/)
  })

  it('throws when the parameter is absent', async () => {
    ssmMock
      .on(GetParameterCommand)
      .rejects(Object.assign(new Error('nf'), { name: 'ParameterNotFound' }))
    await expect(
      runRevokeToken(['--label', 'ana'], { ssm: new SSMClient({}), out: () => {} }),
    ).rejects.toThrow(/nothing to revoke/)
  })
})
