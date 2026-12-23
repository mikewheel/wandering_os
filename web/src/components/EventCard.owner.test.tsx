import { createRef } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { Ev, EvType } from '../types'
import { EventCard, type EventCardProps, type OwnerAction } from './EventCard'

const ev = (id: string, type: EvType, minute: number, text: string | null = `${type} ${id}`): Ev => ({
  id,
  type,
  t: new Date(Date.UTC(2026, 5, 26, 16, minute)).toISOString(),
  text,
  coords: null,
  asset: null,
  replyTo: null,
})

const EVENTS: Ev[] = [
  ev('start', 'trip_start', 0, null),
  ev('photo', 'photo', 10),
  ev('note', 'note', 20),
  ev('audio', 'audio', 30),
  ev('workout', 'workout', 35),
  ev('reply', 'bot_reply', 40),
  ev('pause', 'trip_pause', 45, null),
  ev('resume', 'trip_resume', 50, null),
  ev('summary', 'trip_summary', 55),
  ev('end', 'trip_end', 60, null),
]

function renderCard(activeIndex: number, props: Partial<EventCardProps> = {}) {
  const onOwnerAction = vi.fn<(action: OwnerAction) => void>()
  const onNav = vi.fn()
  const utils = render(
    <EventCard
      events={EVENTS}
      activeIndex={activeIndex}
      onNav={onNav}
      owner
      onOwnerAction={onOwnerAction}
      {...props}
    />,
  )
  return { onOwnerAction, onNav, ...utils }
}

const ownerButtons = () => {
  const group = screen.queryByRole('group', { name: 'Owner actions' })
  return group ? within(group).getAllByRole('button').map((b) => b.textContent) : []
}

describe('EventCard in owner mode', () => {
  it('shows no owner controls without owner mode', () => {
    render(<EventCard events={EVENTS} activeIndex={1} onNav={vi.fn()} />)
    expect(screen.queryByRole('group', { name: 'Owner actions' })).toBeNull()
    expect(screen.queryByRole('button', { name: /insert here/ })).toBeNull()
  })

  it.each([
    [0, ['Rename trip']],
    [1, ['Edit caption', 'Delete photo']],
    [2, ['Edit note', 'Delete note']],
    [3, ['Edit caption', 'Delete voice note']],
    [4, ['Edit text', 'Delete workout']],
    [5, ['Delete reply']],
    [6, ['Delete pause marker']],
    [7, ['Delete resume marker']],
    [8, ['Edit summary', 'Delete summary']],
  ])('card %i offers %j', (index, buttons) => {
    renderCard(index)
    expect(ownerButtons()).toEqual(buttons)
  })

  it('offers nothing on the trip end card', () => {
    renderCard(9)
    expect(screen.queryByRole('group', { name: 'Owner actions' })).toBeNull()
  })

  it('reports the event id of an edit or a delete, with focus on the pressed button', () => {
    const { onOwnerAction } = renderCard(1)
    const edit = screen.getByRole('button', { name: 'Edit caption' })
    fireEvent.click(edit)
    expect(onOwnerAction).toHaveBeenLastCalledWith({ kind: 'edit', eventId: 'photo' })
    expect(document.activeElement).toBe(edit)

    const remove = screen.getByRole('button', { name: 'Delete photo' })
    fireEvent.click(remove)
    expect(onOwnerAction).toHaveBeenLastCalledWith({ kind: 'delete', eventId: 'photo' })
    expect(document.activeElement).toBe(remove)
  })

  it('reports the neighbours of an insert', () => {
    const { onOwnerAction } = renderCard(1)
    fireEvent.click(screen.getByRole('button', { name: '+ insert here (before this card)' }))
    expect(onOwnerAction).toHaveBeenLastCalledWith({ kind: 'insert', before: EVENTS[0], after: EVENTS[1] })
    fireEvent.click(screen.getByRole('button', { name: '+ insert here (after this card)' }))
    expect(onOwnerAction).toHaveBeenLastCalledWith({ kind: 'insert', before: EVENTS[1], after: EVENTS[2] })
  })

  it('puts the owner buttons after the card and before the insert after it', () => {
    renderCard(1)
    const order = screen.getAllByRole('button').map((b) => b.textContent)
    expect(order).toEqual([
      '‹',
      '›',
      '+ insert here (before this card)',
      'Edit caption',
      'Delete photo',
      '+ insert here (after this card)',
    ])
  })

  it('notes a card whose change the public page does not show yet, for sighted readers only', () => {
    const { rerender } = renderCard(1, { pendingIds: new Set(['photo']) })
    const note = screen.getByText('updating the public page…')
    expect(note.getAttribute('aria-hidden')).toBe('true')
    rerender(<EventCard events={EVENTS} activeIndex={2} onNav={vi.fn()} owner pendingIds={new Set(['photo'])} />)
    expect(screen.queryByText('updating the public page…')).toBeNull()
  })

  it('keeps one status line on the pane in owner mode, the same element from card to card', () => {
    const { rerender } = renderCard(1, { status: 'Saved. The public page updates within a minute.' })
    const line = screen.getByRole('status')
    expect(line.textContent).toBe('Saved. The public page updates within a minute.')
    rerender(<EventCard events={EVENTS} activeIndex={9} onNav={vi.fn()} owner status="" />)
    expect(screen.getByRole('status')).toBe(line)
    expect(line.textContent).toBe('')
  })

  it('has no status line for a visitor', () => {
    render(<EventCard events={EVENTS} activeIndex={1} onNav={vi.fn()} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('keeps the status line when the trip is deleted and the buttons leave', () => {
    const { rerender } = renderCard(1, { status: 'Deleting the trip…' })
    const line = screen.getByRole('status')
    rerender(<EventCard events={EVENTS} activeIndex={1} onNav={vi.fn()} status="Deleted." />)
    expect(screen.queryByRole('group', { name: 'Owner actions' })).toBeNull()
    expect(screen.getByRole('status')).toBe(line)
    expect(line.textContent).toBe('Deleted.')
  })

  it('gives the card to cardRef, which can take focus without a tab stop', () => {
    const cardRef = createRef<HTMLElement>()
    renderCard(1, { cardRef })
    expect(cardRef.current).toBe(screen.getByTestId('event-card'))
    expect(cardRef.current?.tabIndex).toBe(-1)
    cardRef.current?.focus()
    expect(document.activeElement).toBe(cardRef.current)
  })

  it('draws new buttons for a new card, so focus left on a deleted card does not land on the next one', () => {
    const { rerender } = renderCard(1)
    const remove = screen.getByRole('button', { name: 'Delete photo' })
    rerender(<EventCard events={EVENTS.filter((e) => e.id !== 'photo')} activeIndex={1} onNav={vi.fn()} owner />)
    expect(screen.getByRole('button', { name: 'Delete note' })).not.toBe(remove)
    expect(remove.isConnected).toBe(false)
  })
})
