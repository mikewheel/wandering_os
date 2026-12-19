import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { createStatusStore, type DependencyStatus } from './status.js'
import { json, type ApiResult } from './http.js'

/** The check runs every 30 minutes; an older result says nothing about now. */
const MAX_AGE_MS = 2 * 60 * 60 * 1000

export interface HealthDeps {
  load: () => Promise<DependencyStatus | null>
  now?: () => Date
  sha?: string
}

/**
 * GET /v1/health → build info plus the last scheduled dependency check
 * (dependencies.ts). The route is public, so it only reads that result.
 */
export function createHealthHandler(deps: HealthDeps) {
  const now = deps.now ?? (() => new Date())
  return async (): Promise<ApiResult> => {
    const status = await deps.load().catch(() => null)
    const fresh =
      status !== null && now().getTime() - Date.parse(status.checkedAt) <= MAX_AGE_MS
    return json(200, {
      ok: true,
      service: 'wos-api',
      sha: deps.sha ?? 'dev',
      time: now().toISOString(),
      dependencies: fresh ? status : null,
    })
  }
}

let cached: ReturnType<typeof createHealthHandler> | undefined

export const handler = (): Promise<ApiResult> => {
  cached ??= createHealthHandler({
    load: createStatusStore(
      DynamoDBDocumentClient.from(new DynamoDBClient({})),
      process.env.WOS_LEDGER_TABLE ?? '',
    ).load,
    sha: process.env.WOS_BUILD_SHA,
  })
  return cached()
}
