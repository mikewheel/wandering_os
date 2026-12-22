import { describe, expect, it } from 'vitest'
import type { HiddenTripResult } from '@wos/publisher'
import { parseArgs, tripUrl, withheldMessage } from '../src/publish.js'

describe('publish CLI plumbing (PRD §9.2)', () => {
  it('parses --trip and --from-archive', () => {
    expect(parseArgs([])).toEqual({ fromArchive: false, atlas: false })
    expect(parseArgs(['--trip', 'abc'])).toEqual({ trip: 'abc', fromArchive: false, atlas: false })
    expect(parseArgs(['--trip', 'abc', '--from-archive'])).toEqual({
      trip: 'abc',
      fromArchive: true,
      atlas: false,
    })
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument')
  })

  it('parses --atlas (full homepage backfill, PRD §9.7) — no --trip required', () => {
    expect(parseArgs(['--atlas'])).toEqual({ fromArchive: false, atlas: true })
    expect(parseArgs(['--atlas', '--from-archive'])).toEqual({ fromArchive: true, atlas: true })
  })

  it('says a held trip is held until it ends, and how to release it (PRD §9.3)', () => {
    const message = withheldMessage({ tripId: 't1', reason: 'held', deletedObjects: 0 })
    expect(message).toBe(
      'NOT published: t1 is held until it ends, because it started with "Publish while live" off. ' +
        'Removed 0 residual object(s). trip_end publishes it; ' +
        'POST /v1/trips/t1/publish releases it now and it then publishes live.',
    )
  })

  it('says a hidden trip is hidden, and how to un-hide it', () => {
    expect(withheldMessage({ tripId: 't1', reason: 'hidden', deletedObjects: 2 })).toBe(
      'NOT published: t1 is hidden (unpublished). Removed 2 residual object(s). ' +
        'Re-publish from the phone (POST /v1/trips/t1/publish) to un-hide.',
    )
  })

  it('names a reason added to the shared rule later, without the advice for a hidden trip', () => {
    const reason = 'deleted' as HiddenTripResult['reason']
    expect(withheldMessage({ tripId: 't1', reason, deletedObjects: 1 })).toBe(
      'NOT published: t1 is withheld (deleted). Removed 1 residual object(s).',
    )
  })

  it('prints the CloudFront URL when WOS_WEB_URL is set, an s3 hint otherwise', () => {
    expect(tripUrl('t1', { WOS_WEB_URL: 'https://blog.example/' })).toBe(
      'https://blog.example/trips/t1/',
    )
    expect(tripUrl('t1', { WOS_WEB_BUCKET: 'bucket' })).toContain('s3://bucket/trips/t1/')
  })
})
