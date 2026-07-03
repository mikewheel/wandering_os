import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'

export type ApiResult = APIGatewayProxyStructuredResultV2

export const json = (statusCode: number, body: unknown): ApiResult => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

/** 4xx errors render verbatim in the app's "Last error" row — keep them short and actionable. */
export const error = (statusCode: number, message: string): ApiResult =>
  json(statusCode, { error: message })

export const bodyBuffer = (event: APIGatewayProxyEventV2): Buffer =>
  Buffer.from(event.body ?? '', event.isBase64Encoded ? 'base64' : 'utf8')

export const headerOf = (event: APIGatewayProxyEventV2, name: string): string | undefined => {
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}
