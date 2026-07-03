import { describe, expect, it } from 'vitest'
import { createLogger } from '../src/index.js'

describe('structured JSON logger (PRD §16.8)', () => {
  it('emits one parseable JSON line with merged fields', () => {
    const lines: string[] = []
    const log = createLogger('produce', (line) => lines.push(line))
    log.info('accepted', { eventId: 'abc', duplicate: false })
    expect(lines).toHaveLength(1)
    const parsed = JSON.parse(lines[0]!)
    expect(parsed).toMatchObject({
      level: 'info',
      component: 'produce',
      msg: 'accepted',
      eventId: 'abc',
      duplicate: false,
    })
    expect(new Date(parsed.time).getTime()).not.toBeNaN()
  })

  it('serializes Error causes usefully', () => {
    const lines: string[] = []
    const log = createLogger('archiver', (line) => lines.push(line))
    log.error('put failed', { err: new Error('boom') })
    const parsed = JSON.parse(lines[0]!)
    expect(parsed.err).toContain('boom')
  })

  it('supports all four levels', () => {
    const lines: string[] = []
    const log = createLogger('x', (line) => lines.push(line))
    log.debug('d')
    log.info('i')
    log.warn('w')
    log.error('e')
    expect(lines.map((l) => JSON.parse(l).level)).toEqual(['debug', 'info', 'warn', 'error'])
  })
})
