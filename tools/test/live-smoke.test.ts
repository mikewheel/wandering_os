import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = fileURLToPath(new URL('../bin/live-smoke.sh', import.meta.url))
const RESTARTS_QUERY = '--metric-name numRestarts --dimensions Name=Application,Value=wos-stream-intelligence '

/**
 * Stands in for the AWS CLI. It keeps the application's status in a file,
 * logs each call, and publishes the restart count FAKE_RESTARTS as Managed
 * Flink 2 does: as numRestarts, per application.
 */
const FAKE_AWS = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_DIR/calls"
case "$1 $2" in
  "sts get-caller-identity") ;;
  "kinesisanalyticsv2 describe-application")
    if [[ "$*" == *"--query ApplicationDetail.ApplicationStatus "* ]]; then cat "$FAKE_DIR/status"; else echo None; fi ;;
  "kinesisanalyticsv2 list-application-snapshots") echo 1 ;;
  "kinesisanalyticsv2 start-application") echo RUNNING > "$FAKE_DIR/status" ;;
  "kinesisanalyticsv2 stop-application") echo READY > "$FAKE_DIR/status" ;;
  "cloudwatch get-metric-statistics")
    if [[ "$*" == *"${RESTARTS_QUERY}"* ]]; then echo "$FAKE_RESTARTS"; else echo None; fi ;;
  *) echo "fake aws: unexpected call: $*" >&2; exit 1 ;;
esac
`

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wos-live-smoke-'))
  writeFileSync(join(dir, 'aws'), FAKE_AWS)
  // live-up and live-down poll every 10 s
  writeFileSync(join(dir, 'sleep'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(dir, 'aws'), 0o755)
  chmodSync(join(dir, 'sleep'), 0o755)
  writeFileSync(join(dir, 'status'), 'READY\n')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const smoke = (restarts: string) => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    FAKE_DIR: dir,
    FAKE_RESTARTS: restarts,
    WOS_SMOKE_HEALTH_WAIT: '0',
    AWS_REGION: 'us-east-1',
  }
  delete env.WOS_MSF_APP
  const run = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8', timeout: 60_000 })
  const calls = readFileSync(join(dir, 'calls'), 'utf8').split('\n')
  return { ...run, calls }
}

describe('live-smoke.sh', () => {
  it('fails when the job restarted, reading numRestarts for the application', () => {
    const run = smoke('3.0')
    expect(run.calls.filter((call) => call.startsWith('cloudwatch get-metric-statistics'))).toEqual([
      expect.stringContaining(RESTARTS_QUERY),
    ])
    expect(run.stderr).toContain('FAIL — the job restarted (3.0)')
    expect(run.status).toBe(1)
    // the cleanup stops the job so that nothing keeps billing
    expect(run.calls).toContainEqual(expect.stringMatching(/^kinesisanalyticsv2 stop-application .* --force$/))
  })

  it('passes when the job did not restart, after a graceful stop', () => {
    const run = smoke('0.0')
    expect(run.stdout).toContain('numRestarts(recent max)=0.0')
    expect(run.stdout).toContain('live-smoke: PASS')
    expect(run.status).toBe(0)
    expect(run.calls).toContainEqual(expect.stringMatching(/^kinesisanalyticsv2 stop-application .* --no-force$/))
  })
})
