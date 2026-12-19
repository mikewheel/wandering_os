import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import {
  DescribeApplicationCommand,
  KinesisAnalyticsV2Client,
  ListApplicationSnapshotsCommand,
  StartApplicationCommand,
  StopApplicationCommand,
} from '@aws-sdk/client-kinesis-analytics-v2'
import { bearerFrom, createLogger, verifyToken, type TokenEntry } from '@wos/shared'
import { loadTokensFromSsm } from './auth.js'
import { bodyBuffer, error, json, type ApiResult } from './http.js'

const log = createLogger('live')

/**
 * POST /v1/live {desired:"on"|"off"} and GET /v1/live — the phone's remote
 * on/off switch for the MSF Flink stream job (PRD §11.2), the CLI-only step
 * that used to require `just live-up` / `just live-down` at a laptop. Owner
 * only. This is a control-plane route, orthogonal to the event bus: it never
 * touches Kafka, S3, or the graph — it only flips the KDA application between
 * READY (stopped, $0/day) and RUNNING (~$5.30/day).
 *
 * MSF start/stop take minutes, far past the API Gateway sync limit, so this is
 * fire-and-report: a change request returns 202 with the transitional status
 * and the phone polls GET /v1/live until it settles. Deliberately WYSIWYG —
 * there is no auto-off timer or trip-end hook. If the owner turns it on and
 * leaves it, it stays on until they turn it off.
 */
export interface LiveDeps {
  kda: KinesisAnalyticsV2Client
  loadTokens: () => Promise<TokenEntry[]>
  env: { appName: string }
}

// The MSF ApplicationStatus values this handler branches on. The app also
// passes through UPDATING / AUTOSCALING / MAINTENANCE etc.; those are reported
// verbatim by GET and treated as "busy, retry later" (409) by a change request.
const RUNNING = 'RUNNING'
const READY = 'READY'
const STARTING = 'STARTING'
const STOPPING = 'STOPPING'

/** Shape the phone renders: the raw status plus two derived booleans. */
const liveBody = (status: string) => ({
  status,
  running: status === RUNNING,
  // READY is the only state that bills $0 — everything else has KPUs provisioned.
  billing: status === READY ? 'idle' : 'live',
})

/** The MSF property group JobConfig.java reads its Kafka config from. */
const FLINK_PROPERTY_GROUP = 'wos.flink'
/** The value both SASL props were seeded with before PR #44 wired secret.arn. */
const PLACEHOLDER_SASL = 'set-after-confluent-signup'

/** DescribeApplication distilled to what this route branches on. */
interface AppInfo {
  status: string
  /** The wos.flink PropertyMap; empty when the config could not be read. */
  flinkProps: Record<string, string>
}

/**
 * Config-level Confluent preflight, mirroring tools/bin/live-up.sh: refuse to
 * start (and bill for) a job whose credentials are visibly broken. Returns a
 * short reason, or undefined when the config looks startable.
 *
 * Fails OPEN when the property map is empty — an unreadable config must not
 * block a legitimate start (this route never had the check before). It catches
 * the placeholder generations; it can NOT catch a stale JAR that ignores
 * secret.arn and silently falls back to PLAINTEXT (that skew is invisible from
 * the control plane) — the stop-side force fallback is the safety net for that.
 */
const confluentCredProblem = (props: Record<string, string>): string | undefined => {
  if (Object.keys(props).length === 0) return undefined
  if (Object.values(props).some((v) => v.includes(PLACEHOLDER_SASL))) {
    return 'the Flink app still carries placeholder SASL properties — dispatch backend-deploy + flink-deploy first'
  }
  const configured = (props['secret.arn'] ?? '') !== '' || (props['sasl.username'] ?? '') !== ''
  if (!configured) {
    return 'the Flink app has no Confluent credentials configured (no secret.arn) — check the Flink stack deploy'
  }
  return undefined
}

export function createLiveHandler(deps: LiveDeps) {
  const describeApp = async (): Promise<AppInfo> => {
    const res = await deps.kda.send(
      new DescribeApplicationCommand({ ApplicationName: deps.env.appName }),
    )
    const detail = res.ApplicationDetail
    const group =
      detail?.ApplicationConfigurationDescription?.EnvironmentPropertyDescriptions?.PropertyGroupDescriptions?.find(
        (g) => g.PropertyGroupId === FLINK_PROPERTY_GROUP,
      )
    return {
      status: detail?.ApplicationStatus ?? 'UNKNOWN',
      flinkProps: group?.PropertyMap ?? {},
    }
  }

  const startLive = async (app: AppInfo): Promise<ApiResult> => {
    if (app.status === RUNNING || app.status === STARTING) {
      // Already up (or on its way) — idempotent, and crucially no second
      // start-application so a double-tap can't double-provision.
      return json(200, liveBody(app.status))
    }
    if (app.status !== READY) {
      return error(
        409,
        `live mode is ${app.status.toLowerCase()} — wait for it to settle, then retry`,
      )
    }
    // Preflight the Confluent credentials before provisioning KPUs — refuse a
    // start that could only crash-loop (and bill). Mirrors tools/bin/live-up.sh.
    const credProblem = confluentCredProblem(app.flinkProps)
    if (credProblem) {
      return error(409, `live mode can't start — ${credProblem}`)
    }
    // Restore from the latest savepoint when one exists (no topic reprocessing);
    // otherwise start fresh from EARLIEST. Mirrors tools/bin/live-up.sh.
    const snaps = await deps.kda.send(
      new ListApplicationSnapshotsCommand({ ApplicationName: deps.env.appName }),
    )
    const restore = (snaps.SnapshotSummaries?.length ?? 0) > 0
    await deps.kda.send(
      new StartApplicationCommand({
        ApplicationName: deps.env.appName,
        RunConfiguration: {
          ApplicationRestoreConfiguration: {
            ApplicationRestoreType: restore
              ? 'RESTORE_FROM_LATEST_SNAPSHOT'
              : 'SKIP_RESTORE_FROM_SNAPSHOT',
          },
          // An operator whose state changed shape gets a new uid and starts empty.
          FlinkRunConfiguration: { AllowNonRestoredState: true },
        },
      }),
    )
    log.info('live start requested', { restoredFromSnapshot: restore })
    return json(202, { ...liveBody(STARTING), restoredFromSnapshot: restore })
  }

  const stopLive = async (status: string): Promise<ApiResult> => {
    if (status === READY || status === STOPPING) {
      return json(200, liveBody(status))
    }
    if (status !== RUNNING) {
      return error(409, `live mode is ${status.toLowerCase()} — wait for it to settle, then retry`)
    }
    // Force:false = graceful stop; MSF takes a savepoint first so the next
    // start restores state instead of reprocessing the whole topic. Mirrors
    // `--no-force` in tools/bin/live-down.sh.
    try {
      await deps.kda.send(
        new StopApplicationCommand({ ApplicationName: deps.env.appName, Force: false }),
      )
      log.info('live stop requested (graceful, savepoint)')
      return json(202, liveBody(STOPPING))
    } catch (err) {
      // A graceful stop snapshots first, and MSF rejects that with
      // InvalidApplicationConfigurationException when the job is crash-looping
      // ("currently experiencing downtime") — it can't snapshot a job that
      // never stays healthily RUNNING. Without a fallback the off-switch is
      // useless exactly when it is needed most, so force-stop instead. No
      // savepoint is taken, but a crash-looping job has no clean state worth
      // keeping — this is precisely the wall `just live-down` hit, which is why
      // the incident needed a hand-run --force. Any other error is real: rethrow
      // so the outer handler maps it (ResourceInUseException → 409, etc.).
      if ((err instanceof Error ? err.name : '') !== 'InvalidApplicationConfigurationException') {
        throw err
      }
      log.warn('graceful stop rejected (cannot snapshot); forcing stop', { err })
      await deps.kda.send(
        new StopApplicationCommand({ ApplicationName: deps.env.appName, Force: true }),
      )
      return json(202, { ...liveBody(STOPPING), forced: true })
    }
  }

  return async (event: APIGatewayProxyEventV2): Promise<ApiResult> => {
    try {
      const token = verifyToken(bearerFrom(event.headers ?? {}), await deps.loadTokens())
      if (!token) return error(401, 'missing or invalid bearer token')
      if (token.role !== 'owner') return error(403, 'live mode is owner-only')

      const method = event.requestContext.http.method
      if (method === 'GET') return json(200, liveBody((await describeApp()).status))
      if (method !== 'POST') {
        return error(405, 'use GET to read live status or POST {"desired":"on"|"off"} to change it')
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(bodyBuffer(event).toString('utf8') || '{}')
      } catch {
        return error(400, 'body is not valid JSON')
      }
      const desired = (parsed as { desired?: unknown })?.desired
      if (desired !== 'on' && desired !== 'off') {
        return error(400, 'body must be {"desired":"on"} or {"desired":"off"}')
      }

      const app = await describeApp()
      return desired === 'on' ? await startLive(app) : await stopLive(app.status)
    } catch (err) {
      // Map the KDA SDK's typed errors to something actionable — the laptop
      // scripts this route replaces printed "app not found — deploy it first",
      // and an opaque 500 would throw that diagnosability away.
      const name = err instanceof Error ? err.name : ''
      if (name === 'ResourceNotFoundException') {
        return error(404, `live-mode app "${deps.env.appName}" not found — is the Flink stack deployed?`)
      }
      if (name === 'AccessDeniedException') {
        log.error('live denied by IAM', { err })
        return error(502, 'live mode is not authorized to control the Flink app — check the API IAM role')
      }
      if (name === 'ResourceInUseException') {
        // MSF rejects start/stop against an app already transitioning.
        return error(409, 'live mode is mid-transition — wait a moment and retry')
      }
      log.error('live failed', { err })
      return error(500, 'internal error')
    }
  }
}

let defaults: LiveDeps | undefined

const defaultDeps = (): LiveDeps => {
  defaults ??= {
    kda: new KinesisAnalyticsV2Client({}),
    loadTokens: loadTokensFromSsm,
    env: { appName: process.env.WOS_MSF_APP ?? 'wos-stream-intelligence' },
  }
  return defaults
}

export const handler = (event: APIGatewayProxyEventV2): Promise<ApiResult> =>
  createLiveHandler(defaultDeps())(event)
