import { describe, expect, it } from 'vitest'
import { childLogger, createLogger } from '../src/index.js'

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

describe('bound fields', () => {
  const capture = () => {
    const lines: string[] = []
    const parsed = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    return { sink: (line: string) => lines.push(line), parsed }
  }

  it('childLogger adds its fields to every line and keeps the component', () => {
    const { sink, parsed } = capture()
    const log = childLogger(createLogger('produce', sink), { requestId: 'Ix2rChLRIAMEZIw=' })
    log.info('request', { events: 1 })
    log.warn('rejected', { status: 400 })
    log.debug('d')
    log.error('e')
    expect(parsed()).toEqual([
      expect.objectContaining({ component: 'produce', msg: 'request', requestId: 'Ix2rChLRIAMEZIw=', events: 1 }),
      expect.objectContaining({ level: 'warn', msg: 'rejected', requestId: 'Ix2rChLRIAMEZIw=', status: 400 }),
      expect.objectContaining({ level: 'debug', requestId: 'Ix2rChLRIAMEZIw=' }),
      expect.objectContaining({ level: 'error', requestId: 'Ix2rChLRIAMEZIw=' }),
    ])
  })

  it('a field passed to a call wins over a bound field', () => {
    const { sink, parsed } = capture()
    childLogger(createLogger('x', sink), { outcome: 'bound', a: 1 }).info('m', { outcome: 'call' })
    expect(parsed()[0]).toMatchObject({ outcome: 'call', a: 1 })
  })

  it('a child of a child carries both sets of fields', () => {
    const { sink, parsed } = capture()
    childLogger(childLogger(createLogger('x', sink), { a: 1, b: 1 }), { b: 2, c: 3 }).info('m')
    expect(parsed()[0]).toMatchObject({ a: 1, b: 2, c: 3 })
  })

  it('leaves the parent without the child fields', () => {
    const { sink, parsed } = capture()
    const parent = createLogger('x', sink)
    childLogger(parent, { requestId: 'r1' }).info('child')
    parent.info('m')
    expect(parsed()[0]).toHaveProperty('requestId', 'r1')
    expect(parsed()[1]).not.toHaveProperty('requestId')
  })

  it('binds fields to a logger built by hand', () => {
    const calls: unknown[] = []
    const log = childLogger(
      { debug: () => {}, info: (msg, fields) => calls.push({ msg, fields }), warn: () => {}, error: () => {} },
      { requestId: 'r1' },
    )
    log.info('m', { a: 1 })
    expect(calls).toEqual([{ msg: 'm', fields: { requestId: 'r1', a: 1 } }])
  })

  it('leaves out a bound field whose value is undefined', () => {
    const lines: string[] = []
    childLogger(createLogger('x', (line) => lines.push(line)), { requestId: undefined }).info('m')
    expect(lines[0]).not.toContain('requestId')
  })

  it('renders a bound Error as its name and message', () => {
    const { sink, parsed } = capture()
    childLogger(createLogger('x', sink), { cause: new TypeError('bad') }).info('m')
    expect(parsed()[0]!.cause).toBe('TypeError: bad')
  })
})

describe('a log call never throws', () => {
  it('writes the line without its fields when they cannot be serialized', () => {
    const lines: string[] = []
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const log = createLogger('graph-writer', (line) => lines.push(line))
    expect(() => log.info('processed', { eventId: 'e1', circular })).not.toThrow()
    expect(() => childLogger(log, { big: 10n }).error('record failed')).not.toThrow()
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(parsed).toEqual([
      expect.objectContaining({ level: 'info', component: 'graph-writer', msg: 'processed' }),
      expect.objectContaining({ level: 'error', msg: 'record failed' }),
    ])
    expect(parsed[0]).not.toHaveProperty('eventId')
    expect(String(parsed[0]!.logError)).toMatch(/fields not serializable/)
  })

  it('ignores a sink that throws', () => {
    const log = createLogger('x', () => {
      throw new Error('EPIPE')
    })
    expect(() => log.info('m', { a: 1 })).not.toThrow()
    expect(() => childLogger(log, { b: 2 }).warn('m')).not.toThrow()
  })
})
