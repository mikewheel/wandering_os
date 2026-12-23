import { useRef, type MouseEvent, type Ref, type TouchEvent } from 'react'
import { typeColor, typeLabel } from '../lib/colors'
import { formatDayTime, formatDuration } from '../lib/format'
import type { NavSource } from '../lib/brushLink'
import { playableMedia } from '../lib/media'
import { deleteLabel, editLabel } from '../lib/ownerRules'
import type { Ev } from '../types'
import { VideoBody, VoiceNoteBody } from './MediaPlayer'

function CardBody({ e, events, onPlay }: { e: Ev; events: readonly Ev[]; onPlay?: () => void }) {
  switch (e.type) {
    case 'photo':
      return (
        <figure className="card-photo">
          <img
            key={e.id}
            src={e.asset?.src}
            alt={e.text ?? 'Photo from the trip'}
            width={e.asset?.w}
            height={e.asset?.h}
          />
          {e.text && <figcaption>{e.text}</figcaption>}
        </figure>
      )
    case 'note':
      return <blockquote className="card-note">{e.text}</blockquote>
    case 'audio':
      return <VoiceNoteBody e={e} onPlay={onPlay} />
    case 'video':
      return <VideoBody e={e} onPlay={onPlay} />
    case 'bot_reply': {
      const asked = e.replyTo ? events.find((x) => x.id === e.replyTo) : undefined
      return (
        <div className="card-bot">
          {asked?.text && <p className="bot-quote">{asked.text}</p>}
          <p className="bot-reply">{e.text}</p>
        </div>
      )
    }
    case 'trip_start':
      return <p className="card-tripmark">— trip begins —</p>
    case 'trip_end':
      return <p className="card-tripmark">— trip ends —</p>
    default:
      return <p className="card-note">{e.text}</p>
  }
}

/** An owner button on the card. The Viewer opens the dialog for it. */
export type OwnerAction =
  | { kind: 'insert'; before: Ev; after: Ev }
  | { kind: 'edit'; eventId: string }
  | { kind: 'delete'; eventId: string }

export interface EventCardProps {
  events: readonly Ev[]
  activeIndex: number
  onNav: (index: number, source: NavSource) => void
  /** A voice note or video on the card started playing. */
  onHold?: () => void
  /** Owner mode: the insert, edit and delete buttons. */
  owner?: boolean
  onOwnerAction?: (action: OwnerAction) => void
  /** Events with an accepted owner change that the public page does not show yet. */
  pendingIds?: ReadonlySet<string>
  /** The card, which takes focus after a delete or an insert. */
  cardRef?: Ref<HTMLElement>
  /**
   * The owner status line: what became of the last change, and of the trip.
   * It shows without `owner` too, as the buttons leave with a deleted trip.
   */
  status?: string
}

/**
 * The event card pane (right / below the map): one event at a time, ‹ › nav,
 * swipe, and — in owner mode — "+ insert here" gap-fill affordances between
 * adjacent cards (PRD §9.4) and the edit and delete buttons the card's type
 * allows.
 */
export function EventCard({
  events,
  activeIndex,
  onNav,
  onHold,
  owner = false,
  onOwnerAction,
  pendingIds,
  cardRef,
  status = '',
}: EventCardProps) {
  const e = events[activeIndex]
  const touchX = useRef<number | null>(null)

  if (!e) return null

  const onTouchStart = (ev: TouchEvent) => {
    // a drag along a player's seek bar belongs to the player
    const onPlayer = ev.target instanceof Element && ev.target.closest('audio, video') !== null
    touchX.current = onPlayer ? null : (ev.touches[0]?.clientX ?? null)
  }
  const onTouchEnd = (ev: TouchEvent) => {
    const startX = touchX.current
    touchX.current = null
    const endX = ev.changedTouches[0]?.clientX
    if (startX === null || endX === undefined) return
    const dx = endX - startX
    if (Math.abs(dx) < 48) return
    onNav(activeIndex + (dx < 0 ? 1 : -1), 'card')
  }

  const media = playableMedia(e.type, e.media)
  // Safari does not focus a clicked button; the dialog returns focus to it.
  const report = (action: OwnerAction) => (click: MouseEvent<HTMLButtonElement>) => {
    click.currentTarget.focus()
    onOwnerAction?.(action)
  }
  const previous = events[activeIndex - 1]
  const next = events[activeIndex + 1]
  const editText = owner ? editLabel(e.type) : null
  const deleteText = owner ? deleteLabel(e.type) : null

  return (
    <div className="card-pane" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <div className="card-nav">
        <button
          type="button"
          className="nav-btn"
          aria-label="Previous event"
          disabled={activeIndex === 0}
          onClick={() => onNav(activeIndex - 1, 'card')}
        >
          ‹
        </button>
        <span className="card-counter" data-testid="event-counter" aria-live="polite">
          Event {activeIndex + 1} / {events.length}
        </span>
        <button
          type="button"
          className="nav-btn"
          aria-label="Next event"
          disabled={activeIndex === events.length - 1}
          onClick={() => onNav(activeIndex + 1, 'card')}
        >
          ›
        </button>
      </div>

      {owner && previous && (
        <button type="button" className="insert-btn" onClick={report({ kind: 'insert', before: previous, after: e })}>
          + insert here (before this card)
        </button>
      )}

      <article ref={cardRef} className="card" data-testid="event-card" data-type={e.type} tabIndex={-1}>
        <header className="card-head">
          <span className="type-badge" style={{ color: typeColor(e.type) }}>
            {typeLabel(e.type)}
            {media && <span className="card-duration"> · {formatDuration(media.durationSec)}</span>}
          </span>
          <time className="card-time" dateTime={e.t}>
            {formatDayTime(e.t)}
          </time>
        </header>
        <CardBody e={e} events={events} onPlay={onHold} />
        {/* card-footer slot reserved for comments (PRD §14) */}
        <footer className="card-foot" />
      </article>

      {(editText || deleteText) && (
        // Keyed by event: a new card gets new buttons, so the focus a dialog
        // hands back after a delete does not land on the next card's button.
        <div key={e.id} className="owner-actions" role="group" aria-label="Owner actions">
          {editText && (
            <button type="button" className="owner-btn" onClick={report({ kind: 'edit', eventId: e.id })}>
              {editText}
            </button>
          )}
          {deleteText && (
            <button
              type="button"
              className="owner-btn owner-btn-danger"
              onClick={report({ kind: 'delete', eventId: e.id })}
            >
              {deleteText}
            </button>
          )}
          {pendingIds?.has(e.id) && (
            // The status line says this to screen readers.
            <span className="owner-pending" aria-hidden="true">
              updating the public page…
            </span>
          )}
        </div>
      )}

      {owner && next && (
        <button type="button" className="insert-btn" onClick={report({ kind: 'insert', before: e, after: next })}>
          + insert here (after this card)
        </button>
      )}

      {(owner || status !== '') && (
        // One polite live region for the whole owner session, mounted while owner mode is on.
        <p className="owner-status" role="status">
          {status}
        </p>
      )}
    </div>
  )
}
