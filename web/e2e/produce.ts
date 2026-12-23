import type { Request } from '@playwright/test'
import { parseMultipart } from '../../services/api/src/multipart'

export type Envelope = Record<string, unknown> & { meta: Record<string, unknown> }

/** What the API answers to a form without a plain `event` field, such as one that carries the event as a file. */
export const NO_EVENT = { error: 'multipart body must include an `event` (or `events`) part' }

/** The event a `POST /v1/produce` carries, read by the API's own parser, or null when the API would find none. */
export async function producedEvent(request: Request): Promise<Envelope | null> {
  const contentType = request.headers()['content-type'] ?? ''
  const { fields } = await parseMultipart(contentType, request.postDataBuffer() ?? Buffer.alloc(0), 4 * 1024 * 1024)
  return fields.event === undefined ? null : (JSON.parse(fields.event) as Envelope)
}
