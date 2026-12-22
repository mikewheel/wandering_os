import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Ev, TripMeta } from '../types'
import { EventCard } from './EventCard'

const TRIP: TripMeta = {
  id: 't1',
  name: 'Maiden Voyage',
  startedAt: '2026-07-08T00:00:00.000Z',
  endedAt: null,
  summary: '',
  status: 'live',
  stats: { km: 1, days: 1, events: 3 },
}

const ev = (id: string, over: Partial<Ev> = {}): Ev => ({
  id,
  type: 'note',
  t: '2026-07-08T00:50:00.000Z',
  text: `note ${id}`,
  coords: null,
  asset: null,
  replyTo: null,
  ...over,
})

const EVENTS: Ev[] = [
  ev('e0'),
  ev('e1', {
    type: 'audio',
    text: 'Sound of rain',
    media: { kind: 'audio', src: '/trips/t1/assets/e1.m4a', durationSec: 10.7 },
    transcript: 'Rain on the roof, mostly.',
  }),
  ev('e2'),
]

function renderCard(activeIndex: number, events: Ev[] = EVENTS) {
  const onNav = vi.fn()
  const onHold = vi.fn()
  render(
    <EventCard
      events={events}
      activeIndex={activeIndex}
      onNav={onNav}
      onHold={onHold}
      trip={TRIP}
      apiBase=""
      ownerToken={null}
    />,
  )
  return { onNav, onHold, card: screen.getByTestId('event-card') }
}

const swipe = (el: Element, fromX: number, toX: number) => {
  fireEvent.touchStart(el, { touches: [{ clientX: fromX }] })
  fireEvent.touchEnd(el, { changedTouches: [{ clientX: toX }] })
}

describe('EventCard with a voice note', () => {
  it('plays the recording and shows its length beside the type', () => {
    const { card } = renderCard(1)
    expect(screen.getByLabelText('Voice note: Sound of rain').tagName).toBe('AUDIO')
    expect(card.querySelector('.type-badge')!.textContent).toBe('Audio · 0:11')
    expect(screen.getByText('Rain on the roof, mostly.')).toBeTruthy()
  })

  it('keeps the card when a swipe starts on the player', () => {
    const { onNav } = renderCard(1)
    swipe(screen.getByLabelText('Voice note: Sound of rain'), 200, 40)
    expect(onNav).not.toHaveBeenCalled()
  })

  it('moves the card when a swipe starts elsewhere on it', () => {
    const { onNav } = renderCard(1)
    swipe(screen.getByText('Sound of rain'), 200, 40)
    expect(onNav).toHaveBeenCalledWith(2, 'card')
  })

  it('holds a live card in place once the recording plays', () => {
    const { onHold } = renderCard(1)
    fireEvent.play(screen.getByLabelText('Voice note: Sound of rain'))
    expect(onHold).toHaveBeenCalledTimes(1)
  })

  it('shows no length for a voice note published without a file', () => {
    const { card } = renderCard(0, [ev('e0', { type: 'audio', text: 'Sound of rain' })])
    expect(card.querySelector('.type-badge')!.textContent).toBe('Audio')
    expect(card.querySelector('audio')).toBeNull()
  })
})

describe('EventCard with a video', () => {
  const VIDEO_EVENTS: Ev[] = [
    ev('e0'),
    ev('e1', {
      type: 'video',
      text: 'Ferry leaving',
      asset: { src: '/trips/t1/assets/e1.jpg', thumb: '/trips/t1/assets/e1.thumb.jpg', w: 1280, h: 720 },
      media: { kind: 'video', src: '/trips/t1/assets/e1.mp4', durationSec: 42, w: 1280, h: 720 },
    }),
    ev('e2'),
  ]

  it('plays the video and shows its length beside the type', () => {
    const { card } = renderCard(1, VIDEO_EVENTS)
    expect(card.getAttribute('data-type')).toBe('video')
    expect(screen.getByLabelText('Video: Ferry leaving').tagName).toBe('VIDEO')
    expect(card.querySelector('.type-badge')!.textContent).toBe('Video · 0:42')
  })

  it('keeps the card when a swipe starts on the player, and holds a live card once it plays', () => {
    const { onNav, onHold } = renderCard(1, VIDEO_EVENTS)
    const player = screen.getByLabelText('Video: Ferry leaving')
    swipe(player, 40, 200)
    expect(onNav).not.toHaveBeenCalled()
    fireEvent.play(player)
    expect(onHold).toHaveBeenCalledTimes(1)
  })
})
