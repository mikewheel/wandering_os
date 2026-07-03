import { json, type ApiResult } from './http.js'

/** GET /v1/health → build info (PRD acceptance §5.8). */
export const handler = async (): Promise<ApiResult> =>
  json(200, {
    ok: true,
    service: 'wos-api',
    sha: process.env.WOS_BUILD_SHA ?? 'dev',
    time: new Date().toISOString(),
  })
