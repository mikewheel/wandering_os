import type { EvType } from '../types'

/** Marker / tick / card-accent palette (PRD §9.5). */
export const TYPE_COLORS: Record<EvType, string> = {
  photo: '#4A90D9',
  note: '#E8A33D',
  audio: '#9B6DD6',
  video: '#B8C94A',
  workout: '#D96FA8',
  bot_reply: '#6BCB77',
  trip_start: '#3EB8A5',
  trip_end: '#E05C5C',
  trip_summary: '#3EB8A5',
  // intentional-quiet markers render in the route's neutral gray family
  trip_pause: '#8A8377',
  trip_resume: '#8A8377',
}

/** Route polyline: neutral warm gray, drawn at 80% opacity. */
export const ROUTE_COLOR = '#B9AFA3'
export const STAY_COLOR = '#3EB8A5'

export const typeColor = (t: EvType): string => TYPE_COLORS[t] ?? '#8A8377'

const LABELS: Record<EvType, string> = {
  photo: 'Photo',
  note: 'Note',
  audio: 'Audio',
  video: 'Video',
  workout: 'Workout',
  bot_reply: 'Bot',
  trip_start: 'Trip start',
  trip_end: 'Trip end',
  trip_summary: 'Trip summary',
  trip_pause: 'Paused',
  trip_resume: 'Resumed',
}

export const typeLabel = (t: EvType): string => LABELS[t] ?? t
