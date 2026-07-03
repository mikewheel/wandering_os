import { describe, expect, it } from 'vitest'
import { parseTrigger } from '../src/trigger.js'

describe('parseTrigger (PRD §3.4 trigger + §8.1 interview mode)', () => {
  it('parses a plain ask as a reply trigger with the prompt preserved', () => {
    expect(parseTrigger('@bot what do you think of this place?')).toEqual({
      mode: 'reply',
      prompt: 'what do you think of this place?',
    })
  })

  it('is case-insensitive on @bot and tolerates leading whitespace', () => {
    expect(parseTrigger('  @BoT hello there')).toEqual({ mode: 'reply', prompt: 'hello there' })
  })

  it('detects interview mode, case-insensitive on the word after the trigger', () => {
    expect(parseTrigger('@bot interview')).toEqual({ mode: 'interview' })
    expect(parseTrigger('@Bot INTERVIEW')).toEqual({ mode: 'interview' })
    expect(parseTrigger('@bot Interview please')).toEqual({ mode: 'interview' })
    expect(parseTrigger('@bot: interview')).toEqual({ mode: 'interview' })
  })

  it('does not treat interview-prefixed words as interview mode', () => {
    expect(parseTrigger('@bot interviewers are everywhere')).toEqual({
      mode: 'reply',
      prompt: 'interviewers are everywhere',
    })
  })

  it('requires a word boundary after @bot', () => {
    expect(parseTrigger('@botanical gardens')).toBeNull()
  })

  it('returns null for non-trigger, empty, and null text', () => {
    expect(parseTrigger('just a note about lunch')).toBeNull()
    expect(parseTrigger('')).toBeNull()
    expect(parseTrigger(null)).toBeNull()
    expect(parseTrigger(undefined)).toBeNull()
  })

  it('a bare @bot with nothing after it is still a reply trigger', () => {
    expect(parseTrigger('@bot')).toEqual({ mode: 'reply', prompt: '' })
  })
})
