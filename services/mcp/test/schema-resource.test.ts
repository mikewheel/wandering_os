import { describe, expect, it } from 'vitest'
import { CANONICAL_TYPES, type CanonicalType, type Envelope } from '@wos/shared'
import { labelsFor, nodePropsFor } from '@wos/graph-writer/src/labels.js'
import { GRAPH_SCHEMA_MD } from '../src/schema-resource.js'

/**
 * A client writes its queries from graph://schema, so a label or property that
 * the graph-writer stores and the text leaves out is data nobody asks for.
 */

const NO_NODE: CanonicalType[] = ['event_edit', 'event_delete', 'trip_delete']
const NODE_TYPES = CANONICAL_TYPES.filter((type) => !NO_NODE.includes(type))

/** An event of `type` with everything in `meta` that the graph-writer reads. */
const full = (type: CanonicalType): Envelope => ({
  schema: 1,
  eventId: '0197d2a6-aaaa-4bbb-8ccc-ddddeeeeffff',
  type,
  createdAt: '2026-06-03T18:24:07.412Z',
  tzOffsetMin: -420,
  tripId: 'trip-1',
  streamSessionId: 'session-1',
  text: 'hi',
  meta: {
    lat: 37.7,
    lon: -122.4,
    alt: 16.2,
    hAcc: 5.4,
    s3Key: 'photos/x.jpg',
    mime: 'image/jpeg',
    durationMin: 42,
    end: '2026-06-03T19:06:07.412Z',
    activityType: 'hike',
    replyTo: '0197d2a6-1111-4bbb-8ccc-ddddeeeeffff',
    gapStart: '2026-06-03T18:24:07.412Z',
    gapEnd: '2026-06-03T20:24:07.412Z',
    transcript: 'hello',
    importedAt: '2026-07-02T09:00:00.000Z',
  },
  seq: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  receivedAt: '2026-07-02T09:00:00.000Z',
})

const section = (title: string): string => {
  const [, rest] = GRAPH_SCHEMA_MD.split(`\n## ${title}\n`)
  return rest!.split('\n## ')[0]!
}

describe('graph://schema', () => {
  it('names every label the graph-writer gives an event', () => {
    const labels = new Set(NODE_TYPES.flatMap((type) => labelsFor(full(type))))
    expect(labels).toContain('Workout')
    const text = section('Node labels')
    expect([...labels].filter((label) => !text.includes(`\`:${label}\``))).toEqual([])
  })

  it('names every property the graph-writer gives an event', () => {
    const names = new Set(NODE_TYPES.flatMap((type) => Object.keys(nodePropsFor(full(type)))))
    expect(names).toContain('activityType')
    const text = section('Event properties')
    expect([...names].filter((name) => !new RegExp(`\\b${name}\\b`).test(text))).toEqual([])
  })

  it('names every trip marker type under :Marker', () => {
    const markers = NODE_TYPES.filter((type) => labelsFor(full(type)).includes('Marker'))
    const row = section('Node labels')
      .split('\n')
      .find((line) => line.includes('`:Marker`'))!
    expect(markers.filter((type) => !row.includes(type.replace('trip_', '')))).toEqual([])
  })
})
