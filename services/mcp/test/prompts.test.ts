import { describe, expect, it } from 'vitest'
import { PROMPTS } from '../src/prompts.js'

/** The tools every tier has; `query_graph` answers the owner token only. */
const TOOL_NAMES = [
  'list_trips',
  'get_trip',
  'get_route',
  'get_timeline',
  'get_stays',
  'get_event',
  'where_at',
]

describe('the §12 prompt book', () => {
  it('ships exactly the top eight', () => {
    expect(PROMPTS.map((prompt) => prompt.name)).toEqual([
      'where-is-mike-now',
      'latest-capture',
      'sixty-second-recap',
      'best-photo-of-day',
      'nature-documentary',
      'noir-detective',
      'longest-dwell',
      'quiz-me',
    ])
  })

  it.each(PROMPTS.map((prompt) => [prompt.name, prompt] as const))(
    '%s builds non-empty text that steers toward the tools',
    (_name, prompt) => {
      const text = prompt.build({})
      expect(text.length).toBeGreaterThan(50)
      expect(TOOL_NAMES.some((tool) => text.includes(tool))).toBe(true)
    },
  )

  it.each(PROMPTS.map((prompt) => [prompt.name, prompt] as const))(
    '%s keeps to the tools every tier has',
    (_name, prompt) => {
      expect(prompt.build({ day: '2026-07-04', rounds: '3' })).not.toContain('query_graph')
    },
  )

  it('interpolates provided arguments', () => {
    const withArgs = PROMPTS.filter((prompt) => prompt.args)
    expect(withArgs.length).toBeGreaterThan(0)
    for (const prompt of withArgs) {
      const [argName] = Object.keys(prompt.args!)
      const text = prompt.build({ [argName!]: 'MARKER-VALUE' })
      expect(text).toContain('MARKER-VALUE')
    }
  })

  it('falls back to sensible defaults without arguments', () => {
    expect(PROMPTS.find((prompt) => prompt.name === 'quiz-me')!.build({})).toContain('3')
    expect(PROMPTS.find((prompt) => prompt.name === 'best-photo-of-day')!.build({})).toContain(
      'most recent',
    )
    expect(PROMPTS.find((prompt) => prompt.name === 'noir-detective')!.build({})).toContain(
      'most recent',
    )
  })
})
