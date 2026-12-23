import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../../bootstrap/preflight.sh', import.meta.url))
const PACKAGE = new URL('../../package.json', import.meta.url)
const ACCOUNT = '000000000000'
const NEED = 'need 24.15 or later on the 24 line, or 26 or later; 25 is not supported'

let dir: string

/** Puts a command that prints one line on the script's PATH. */
const fake = (command: string, output: string) =>
  writeFileSync(join(dir, command), `#!/bin/sh\necho '${output}'\n`, { mode: 0o755 })

beforeEach(() => {
  // The PATH holds this folder alone, so the script finds no Node but the
  // test's and calls neither AWS nor GitHub.
  dir = mkdtempSync(join(tmpdir(), 'wos-preflight-'))
  symlinkSync('/usr/bin/dirname', join(dir, 'dirname'))
  for (const command of ['npm', 'just', 'gh']) fake(command, 'ok')
  fake('aws', ACCOUNT)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/**
 * What preflight says about Node on a machine that passes every other check,
 * and its exit status. Whatever it says, it goes on to the last check, `gh`.
 */
const preflight = (version?: string) => {
  if (version) fake('node', version)
  const run = spawnSync('/bin/bash', [SCRIPT], {
    env: { PATH: dir, WOS_ACCOUNT_ID: ACCOUNT },
    encoding: 'utf8',
  })
  expect(run.stdout).toContain('✓ gh authenticated')
  return [run.stdout.split('\n').find((line) => line.includes(' node ')), run.status]
}

describe('bootstrap/preflight.sh: the Node version', () => {
  it('is the range package.json asks for', () => {
    const { engines } = JSON.parse(readFileSync(PACKAGE, 'utf8')) as { engines: { node: string } }
    expect(engines.node).toBe('^24.15.0 || >=26')
  })

  it.each(['v24.15.0', 'v24.24.0', 'v26.0.0', 'v27.1.0'])('accepts %s', (version) => {
    expect(preflight(version)).toEqual([`  ✓ node ${version}`, 0])
  })

  it.each(['v22.24.0', 'v24.14.1', 'v25.15.0'])('refuses %s', (version) => {
    expect(preflight(version)).toEqual([`  ✗ node ${version} — ${NEED}`, 1])
  })

  it('names the same range when Node is missing', () => {
    expect(preflight()).toEqual([`  ✗ node not found — ${NEED}`, 1])
  })

  it('reports a Node that does not start', () => {
    writeFileSync(join(dir, 'node'), '#!/bin/sh\nexit 134\n', { mode: 0o755 })
    expect(preflight()).toEqual([`  ✗ node v0 — ${NEED}`, 1])
  })
})
