import { useRef, useState, type TouchEvent } from 'react'
import { typeColor, typeLabel } from '../lib/colors'
import { formatDayTime, formatDuration } from '../lib/format'
import type { NavSource } from '../lib/brushLink'
import { playableMedia } from '../lib/media'
import type { Ev, TripMeta } from '../types'
import { VideoBody, VoiceNoteBody } from './MediaPlayer'
import { InsertComposer } from './OwnerMode'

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

export interface EventCardProps {
  events: readonly Ev[]
  activeIndex: number
  onNav: (index: number, source: NavSource) => void
  trip: TripMeta
  apiBase: string
  ownerToken: string | null
  /** A voice note or video on the card started playing. */
  onHold?: () => void
}

/**
 * The event card pane (right / below the map): one event at a time, ‹ › nav,
 * swipe, and — in owner mode — "+ insert here" gap-fill affordances between
 * adjacent cards (PRD §9.4).
 */
export function EventCard({ events, activeIndex, onNav, trip, apiBase, ownerToken, onHold }: EventCardProps) {
  const e = events[activeIndex]
  const touchX = useRef<number | null>(null)
  const [insertBetween, setInsertBetween] = useState<[number, number] | null>(null)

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
  const before = insertBetween ? events[insertBetween[0]] : undefined
  const after = insertBetween ? events[insertBetween[1]] : undefined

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

      {ownerToken && activeIndex > 0 && (
        <button
          type="button"
          className="insert-btn"
          onClick={() => setInsertBetween([activeIndex - 1, activeIndex])}
        >
          + insert here (before this card)
        </button>
      )}

      <article className="card" data-testid="event-card" data-type={e.type}>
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

      {ownerToken && activeIndex < events.length - 1 && (
        <button
          type="button"
          className="insert-btn"
          onClick={() => setInsertBetween([activeIndex, activeIndex + 1])}
        >
          + insert here (after this card)
        </button>
      )}

      {insertBetween && before && after && ownerToken && (
        <InsertComposer
          trip={trip}
          before={before}
          after={after}
          apiBase={apiBase}
          token={ownerToken}
          onClose={() => setInsertBetween(null)}
        />
      )}
    </div>
  )
}
