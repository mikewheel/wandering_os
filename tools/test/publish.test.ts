import { describe, expect, it } from 'vitest'
import { parseArgs, tripUrl } from '../src/publish.js'

describe('publish CLI plumbing (PRD §9.2)', () => {
  it('parses --trip and --from-archive', () => {
    expect(parseArgs([])).toEqual({ fromArchive: false })
    expect(parseArgs(['--trip', 'abc'])).toEqual({ trip: 'abc', fromArchive: false })
    expect(parseArgs(['--trip', 'abc', '--from-archive'])).toEqual({
      trip: 'abc',
      fromArchive: true,
    })
    expect(() => parseArgs(['--nope'])).toThrow('unknown argument')
  })

  it('prints the CloudFront URL when WOS_WEB_URL is set, an s3 hint otherwise', () => {
    expect(tripUrl('t1', { WOS_WEB_URL: 'https://blog.example/' })).toBe(
      'https://blog.example/trips/t1/',
    )
    expect(tripUrl('t1', { WOS_WEB_BUCKET: 'bucket' })).toContain('s3://bucket/trips/t1/')
  })
})
