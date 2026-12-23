import type { Logger } from '@wos/shared'
import type { WebWriter } from './core.js'

/** How often a conditional write is tried before the publish fails. */
export const WRITE_ATTEMPTS = 3

/**
 * Change a JSON file that other writers change too: read it with its ETag,
 * apply `mutate`, and put the result only if the file is still the one that
 * was read (S3 If-Match, or If-None-Match: * when there was no file). When
 * another writer came first, read and apply again, so both changes stay.
 * After WRITE_ATTEMPTS lost writes it throws, which fails the publish, and
 * the ESM, Lambda or whoever ran the CLI runs it again.
 *
 * `mutate` receives the parsed file, or null when it is absent or unreadable,
 * and whether it exists. `changed: false` skips the write.
 */
export async function updateJson<Result extends { changed: boolean }>(
  writer: WebWriter,
  file: { key: string; cacheControl: string; bodyOf: (result: Result) => unknown },
  mutate: (existing: unknown, exists: boolean) => Result | Promise<Result>,
  log?: Logger,
): Promise<Result> {
  const { key, cacheControl, bodyOf } = file
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    const read = await writer.getJsonWithEtag(key)
    const result = await mutate(read?.body ?? null, read !== null)
    if (!result.changed) return result
    if (await writer.putJsonIf(key, bodyOf(result), cacheControl, read?.etag ?? null)) return result
    log?.warn('conditional write lost a race — re-reading', { key, attempt })
  }
  throw new Error(`${key} conditional write failed after ${WRITE_ATTEMPTS} attempts`)
}
