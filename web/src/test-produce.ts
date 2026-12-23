/**
 * The event of a request to `POST /v1/produce`. The API reads it from a plain
 * form field and refuses one that arrives as a file (`lib/produceForm.test.ts`).
 */
export function sentEvent<T = Record<string, unknown>>(init: RequestInit | undefined): T {
  const field = (init?.body as FormData).get('event')
  if (typeof field !== 'string') throw new Error('The API reads `event` from a plain form field, and this is a file.')
  return JSON.parse(field) as T
}
