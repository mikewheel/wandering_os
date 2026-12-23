import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  browserOffsetMin,
  fromLocalInputValue,
  offsetLabel,
  pickedTime,
  pickerSetsSeconds,
  readerTime,
  timeProblem,
  toLocalInputValue,
  zoneLabel,
} from './tripTime'

/** Node reads the zone from TZ each time it changes, as a browser follows the system's zone. */
const browserZone = process.env.TZ
function setBrowserZone(zone: string): void {
  process.env.TZ = zone
}
afterEach(() => {
  if (browserZone === undefined) delete process.env.TZ
  else process.env.TZ = browserZone
})

// The "Ferry Building" note of web/public/fixtures/sf-archived: 11:03:41 in San Francisco.
const NOTE_T = '2026-06-26T18:03:41.469Z'

describe('browserOffsetMin', () => {
  it("is the browser's offset at the instant, east of UTC, summer time included", () => {
    setBrowserZone('America/New_York')
    expect(browserOffsetMin(NOTE_T)).toBe(-240)
    expect(browserOffsetMin('2026-12-01T18:00:00.000Z')).toBe(-300)
    setBrowserZone('Asia/Kolkata')
    expect(browserOffsetMin(Date.parse(NOTE_T))).toBe(330)
  })

  it('is a plain zero in UTC', () => {
    setBrowserZone('UTC')
    expect(Object.is(browserOffsetMin(NOTE_T), 0)).toBe(true)
  })
})

describe('offsetLabel', () => {
  it.each([
    [-420, 'UTC−07:00'],
    [330, 'UTC+05:30'],
    [0, 'UTC+00:00'],
    [-570, 'UTC−09:30'],
    [840, 'UTC+14:00'],
  ])('%i minutes is %s', (offsetMin, label) => {
    expect(offsetLabel(offsetMin)).toBe(label)
  })
})

describe('toLocalInputValue', () => {
  it.each([
    [-420, '2026-06-26T11:03:41'],
    [0, '2026-06-26T18:03:41'],
    [330, '2026-06-26T23:33:41'],
  ])('shows the wall-clock time at %i minutes, to the second', (offsetMin, value) => {
    expect(toLocalInputValue(NOTE_T, offsetMin)).toBe(value)
  })

  it('moves to the next or the previous day across midnight', () => {
    expect(toLocalInputValue('2026-06-26T20:30:00.000Z', 330)).toBe('2026-06-27T02:00:00')
    expect(toLocalInputValue('2026-06-27T03:15:00.000Z', -420)).toBe('2026-06-26T20:15:00')
  })

  it("shows the browser's wall-clock time for a null offset", () => {
    setBrowserZone('America/New_York')
    expect(toLocalInputValue(NOTE_T, null)).toBe('2026-06-26T14:03:41')
    expect(toLocalInputValue('2026-12-01T18:00:00.000Z', null)).toBe('2026-12-01T13:00:00')
  })
})

describe('fromLocalInputValue', () => {
  it('reads a time without seconds as :00 at the offset, keeping the milliseconds of the original', () => {
    expect(fromLocalInputValue('2026-06-26T12:03', -420, NOTE_T)).toBe('2026-06-26T19:03:00.469Z')
    expect(fromLocalInputValue('2026-06-27T00:03', 330, NOTE_T)).toBe('2026-06-26T18:33:00.469Z')
  })

  it('reads the value Chromium writes for :00 seconds as a new time', () => {
    // The field shows 11:03:00, and the value leaves out ":00".
    expect(fromLocalInputValue('2026-06-26T11:03', -420, NOTE_T)).toBe('2026-06-26T18:03:00.469Z')
  })

  it('reads a time with seconds, keeping the milliseconds of the original', () => {
    expect(fromLocalInputValue('2026-06-26T12:03:05', -420, NOTE_T)).toBe('2026-06-26T19:03:05.469Z')
    // A datetime-local input may write the fraction it does not offer.
    expect(fromLocalInputValue('2026-06-26T12:03:05.000', -420, NOTE_T)).toBe('2026-06-26T19:03:05.469Z')
    expect(fromLocalInputValue(' 2026-06-26T12:03:05 ', 0, NOTE_T)).toBe('2026-06-26T12:03:05.469Z')
  })

  it("reads a time in the browser's zone for a null offset, summer time included", () => {
    setBrowserZone('America/New_York')
    expect(fromLocalInputValue('2026-06-26T12:03', null, NOTE_T)).toBe('2026-06-26T16:03:00.469Z')
    expect(fromLocalInputValue('2026-12-01T12:03:00', null, NOTE_T)).toBe('2026-12-01T17:03:00.469Z')
  })

  it.each([
    '',
    'yesterday',
    '2026-06-26',
    '2026-06-26 12:03',
    '2026-06-26T12',
    '2026-02-30T10:00',
    '2026-13-01T10:00',
    '2026-00-10T10:00',
    '2026-06-00T10:00',
    '2026-06-26T24:00',
    '2026-06-26T12:60',
    '2026-06-26T12:03:60',
    '0026-06-26T12:03',
  ])('names no time for %j', (value) => {
    expect(fromLocalInputValue(value, -420, NOTE_T)).toBeNull()
    expect(fromLocalInputValue(value, null, NOTE_T)).toBeNull()
  })

  it('accepts February 29 in a leap year', () => {
    expect(fromLocalInputValue('2028-02-29T10:00', 0, NOTE_T)).toBe('2028-02-29T10:00:00.469Z')
  })

  it('gives back the instant it showed, for any instant at any offset', () => {
    // A fixed sequence of instants between 2000 and 2040, at offsets from -840 to 840.
    let seed = 0x5eed
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed / 2 ** 31
    }
    for (let i = 0; i < 500; i += 1) {
      const t = new Date(Date.UTC(2000, 0, 1) + Math.floor(next() * 40 * 365.25 * 86_400_000)).toISOString()
      const offsetMin = Math.round(next() * 1680) - 840
      expect(fromLocalInputValue(toLocalInputValue(t, offsetMin), offsetMin, t)).toBe(t)
    }
  })

  it("gives back the instant it showed in the browser's zone", () => {
    setBrowserZone('Australia/Lord_Howe')
    for (const t of [NOTE_T, '2026-12-01T18:00:00.250Z', '2026-04-04T14:59:59.999Z']) {
      expect(fromLocalInputValue(toLocalInputValue(t, null), null, t)).toBe(t)
    }
  })

  it("reads the original's own time as the original in the hour that comes twice when summer time ends", () => {
    // New York turns its clocks back from 2 AM to 1 AM on 1 November 2026.
    setBrowserZone('America/New_York')
    for (const t of ['2026-11-01T05:30:00.469Z', '2026-11-01T06:30:00.469Z']) {
      expect(toLocalInputValue(t, null)).toBe('2026-11-01T01:30:00')
      expect(fromLocalInputValue('2026-11-01T01:30:00', null, t)).toBe(t)
      // Chromium leaves out ":00".
      expect(fromLocalInputValue('2026-11-01T01:30', null, t)).toBe(t)
    }
    // Any other time in that hour is the first of the two.
    expect(fromLocalInputValue('2026-11-01T01:45', null, '2026-11-01T06:30:00.469Z')).toBe('2026-11-01T05:45:00.469Z')
  })
})

describe('pickerSetsSeconds', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is false in WebKit on iOS, the one engine that knows -webkit-touch-callout', () => {
    expect(pickerSetsSeconds((property, value) => property === '-webkit-touch-callout' && value === 'none')).toBe(false)
  })

  it('is true in Chromium, Firefox and desktop Safari, and where CSS.supports is missing', () => {
    expect(pickerSetsSeconds(() => false)).toBe(true)
    vi.stubGlobal('CSS', {})
    expect(pickerSetsSeconds()).toBe(true)
    vi.stubGlobal('CSS', undefined)
    expect(pickerSetsSeconds()).toBe(true)
  })
})

describe('pickedTime', () => {
  const trip = { startedAt: '2026-06-26T16:30:00.000Z', endedAt: '2026-06-26T19:09:14.931Z', tzOffsetMin: -420 }
  /** The trip while it is under way. */
  const live = { ...trip, endedAt: null }
  const now = Date.parse('2026-06-27T08:00:00.000Z')

  it('takes a value without seconds as :00 where the picker sets seconds', () => {
    expect(pickedTime('2026-06-26T11:15', NOTE_T, trip, now, true)).toBe('2026-06-26T18:15:00.469Z')
    expect(pickedTime('2026-06-26T11:03', NOTE_T, trip, now, true)).toBe('2026-06-26T18:03:00.469Z')
    expect(pickedTime('2026-06-26T11:15:20', NOTE_T, trip, now, true)).toBe('2026-06-26T18:15:20.469Z')
  })

  describe('from a picker that sets whole minutes', () => {
    const picked = (value: string, original = NOTE_T, within: Parameters<typeof pickedTime>[2] = trip, at = now) =>
      pickedTime(value, original, within, at, false)

    it("keeps the event's own seconds and milliseconds, at the trip's offset or in the browser's zone", () => {
      expect(picked('2026-06-26T11:15')).toBe('2026-06-26T18:15:41.469Z')
      expect(picked('2026-06-26T11:02')).toBe('2026-06-26T18:02:41.469Z')
      setBrowserZone('America/New_York')
      expect(picked('2026-06-26T14:15', NOTE_T, { ...trip, tzOffsetMin: null })).toBe('2026-06-26T18:15:41.469Z')
    })

    it("gives back the event's own time for its own minute", () => {
      expect(picked('2026-06-26T11:03')).toBe(NOTE_T)
    })

    it('gives it back in both passes of the hour that comes twice when summer time ends', () => {
      setBrowserZone('America/New_York')
      const november = { startedAt: '2026-10-31T12:00:00.000Z', endedAt: '2026-11-02T12:00:00.000Z', tzOffsetMin: null }
      const later = Date.parse('2026-12-01T12:00:00.000Z')
      for (const t of ['2026-11-01T05:30:41.469Z', '2026-11-01T06:30:41.469Z']) {
        expect(picked('2026-11-01T01:30', t, november, later)).toBe(t)
      }
    })

    it('takes a value with seconds as it is, such as the one the field opens with', () => {
      expect(picked('2026-06-26T11:03:41')).toBe(NOTE_T)
      expect(picked('2026-06-26T11:15:20')).toBe('2026-06-26T18:15:20.469Z')
    })

    it("takes :00 in the trip's last minute, or the present one, when its own seconds are past the end or now", () => {
      // The trip ends at 12:09:14.
      expect(picked('2026-06-26T12:09')).toBe('2026-06-26T19:09:00.469Z')
      expect(picked('2026-06-26T12:09', '2026-06-26T18:03:09.250Z')).toBe('2026-06-26T19:09:09.250Z')
      const at = Date.parse('2026-06-26T18:20:30.000Z')
      expect(picked('2026-06-26T11:20', NOTE_T, live, at)).toBe('2026-06-26T18:20:00.469Z')
      expect(picked('2026-06-26T11:19', NOTE_T, live, at)).toBe('2026-06-26T18:19:41.469Z')
    })

    it("takes the trip's start in its first minute when its own seconds are before the start", () => {
      // The trip starts at 9:30:20.
      const from = { ...trip, startedAt: '2026-06-26T16:30:20.250Z' }
      expect(picked('2026-06-26T09:30', '2026-06-26T18:03:10.100Z', from)).toBe('2026-06-26T16:30:20.250Z')
      expect(picked('2026-06-26T09:30', NOTE_T, from)).toBe('2026-06-26T16:30:41.469Z')
      setBrowserZone('America/New_York')
      const unzoned = { ...from, tzOffsetMin: null }
      expect(picked('2026-06-26T12:30', '2026-06-26T18:03:10.100Z', unzoned)).toBe('2026-06-26T16:30:20.250Z')
    })

    it("takes the trip's start or end when :00 lies outside the trip too", () => {
      const short = { ...trip, startedAt: '2026-06-26T16:30:20.250Z', endedAt: '2026-06-26T16:30:50.000Z' }
      expect(picked('2026-06-26T09:30', '2026-06-26T18:03:55.000Z', short)).toBe('2026-06-26T16:30:20.250Z')
      const until = { ...trip, endedAt: '2026-06-26T19:09:00.100Z' }
      expect(picked('2026-06-26T12:09', NOTE_T, until)).toBe('2026-06-26T19:09:00.100Z')
    })

    it('leaves a minute outside the trip to be refused', () => {
      for (const value of ['2026-06-26T09:29', '2026-06-26T12:10']) {
        expect(timeProblem(picked(value)!, trip, now)).not.toBeNull()
      }
    })

    it('gives back the own time of an event outside the trip for its own minute', () => {
      // Seconds after the end, and before the start.
      expect(picked('2026-06-26T12:09', '2026-06-26T19:09:41.469Z')).toBe('2026-06-26T19:09:41.469Z')
      expect(picked('2026-06-26T08:58', '2026-06-26T15:58:12.000Z')).toBe('2026-06-26T15:58:12.000Z')
    })

    it('names no time for an empty field', () => {
      expect(picked('')).toBeNull()
    })
  })
})

describe('timeProblem', () => {
  const archived = { startedAt: '2026-06-26T16:30:00.000Z', endedAt: '2026-06-26T19:09:14.931Z' }
  const live = { startedAt: '2026-07-02T15:05:00.000Z', endedAt: null }
  const now = Date.parse('2026-07-02T16:45:41.886Z')

  it('accepts a time inside the trip, its start and its end included', () => {
    expect(timeProblem(NOTE_T, archived, now)).toBeNull()
    expect(timeProblem(archived.startedAt, archived, now)).toBeNull()
    expect(timeProblem(archived.endedAt, archived, now)).toBeNull()
  })

  it('refuses a time before the trip started', () => {
    expect(timeProblem('2026-06-26T16:29:59.999Z', archived, now)).toBe('That is before the trip started.')
  })

  it('refuses a time after the trip ended', () => {
    expect(timeProblem('2026-06-26T19:09:15.000Z', archived, now)).toBe('That is after the trip ended.')
  })

  it('refuses a time in the future, on a trip that has not ended too', () => {
    expect(timeProblem('2026-07-02T16:45:42.000Z', live, now)).toBe('That time is in the future.')
    expect(timeProblem('2026-07-02T16:45:41.886Z', live, now)).toBeNull()
    expect(timeProblem('2026-07-03T09:00:00.000Z', archived, now)).toBe('That time is in the future.')
  })
})

describe('zoneLabel', () => {
  it("names the trip's offset", () => {
    expect(zoneLabel(-420, NOTE_T)).toBe('Trip time (UTC−07:00)')
  })

  it("names the browser's offset at the instant when the trip has none", () => {
    setBrowserZone('America/New_York')
    expect(zoneLabel(null, NOTE_T)).toBe('Your time zone (UTC−04:00)')
    expect(zoneLabel(null, '2026-12-01T18:00:00.000Z')).toBe('Your time zone (UTC−05:00)')
  })
})

describe('readerTime', () => {
  it('is how the page shows the time, when the reader is in another zone', () => {
    setBrowserZone('America/New_York')
    expect(readerTime(NOTE_T, -420)).toBe('Jun 26 · 2:03 PM')
  })

  it("is null when the reader's offset at that instant is the trip's", () => {
    setBrowserZone('America/Los_Angeles')
    expect(readerTime(NOTE_T, -420)).toBeNull()
    expect(readerTime('2026-12-01T18:00:00.000Z', -420)).toBe('Dec 1 · 10:00 AM')
  })

  it("is null in the browser's own zone", () => {
    setBrowserZone('America/New_York')
    expect(readerTime(NOTE_T, null)).toBeNull()
  })
})
