import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { APIGatewayProxyEventV2 } from 'aws-lambda'

export const fixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'shared',
  'fixtures',
)

export const readFixture = (name: string): string => readFileSync(join(fixturesDir, name), 'utf8')

export interface Part {
  name: string
  data: Buffer | string
  filename?: string
  contentType?: string
}

/** Builds a multipart/form-data body exactly the way the v0.1.0 app does. */
export function multipartBody(boundary: string, parts: Part[]): Buffer {
  const chunks: Buffer[] = []
  const push = (s: string) => chunks.push(Buffer.from(s, 'utf8'))
  for (const part of parts) {
    push(`--${boundary}\r\n`)
    if (part.filename !== undefined) {
      push(`Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n`)
    } else {
      push(`Content-Disposition: form-data; name="${part.name}"\r\n`)
    }
    push(`Content-Type: ${part.contentType ?? 'application/json'}\r\n\r\n`)
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8'))
    push('\r\n')
  }
  push(`--${boundary}--\r\n`)
  return Buffer.concat(chunks)
}

export function apiEvent(options: {
  method?: string
  path?: string
  /** The route API Gateway matched, such as `GET /v1/trips/{tripId}`. */
  routeKey?: string
  headers?: Record<string, string>
  body?: Buffer | string
  isBase64Encoded?: boolean
  query?: Record<string, string>
  pathParameters?: Record<string, string>
}): APIGatewayProxyEventV2 {
  const bodyBuffer =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8')
  const routeKey = options.routeKey ?? '$default'
  return {
    version: '2.0',
    routeKey,
    rawPath: options.path ?? '/v1/produce',
    rawQueryString: '',
    headers: options.headers ?? {},
    queryStringParameters: options.query,
    pathParameters: options.pathParameters,
    requestContext: {
      accountId: 'test',
      apiId: 'test',
      domainName: 'test',
      domainPrefix: 'test',
      http: {
        method: options.method ?? 'POST',
        path: options.path ?? '/v1/produce',
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'test',
      },
      requestId: 'req-1',
      routeKey,
      stage: '$default',
      time: '',
      timeEpoch: 0,
    },
    body: bodyBuffer?.toString(options.isBase64Encoded === false ? 'utf8' : 'base64'),
    isBase64Encoded: options.isBase64Encoded ?? true,
  } as APIGatewayProxyEventV2
}

export const parseBody = (result: { body?: string }): Record<string, unknown> =>
  JSON.parse(result.body ?? '{}')
