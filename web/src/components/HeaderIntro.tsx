import { formatDateRange } from '../lib/format'
import type { TripMeta } from '../types'
import type { ReactNode } from 'react'

export function HeaderIntro({ trip, live, ownerSlot }: { trip: TripMeta; live: boolean; ownerSlot: ReactNode }) {
  return (
    <header className="intro">
      <div className="intro-top">
        <p className="kicker">
          Wandering OS
          {live && (
            <span className="kicker-live" aria-label="This trip is live">
              · live now
            </span>
          )}
        </p>
        {ownerSlot}
      </div>
      <h1 className="trip-name">{trip.name}</h1>
      <p className="trip-facts">
        {formatDateRange(trip.startedAt, trip.endedAt)}
        <span aria-hidden="true"> · </span>
        {trip.stats.km} km
        <span aria-hidden="true"> · </span>
        {trip.stats.days} {trip.stats.days === 1 ? 'day' : 'days'}
        <span aria-hidden="true"> · </span>
        {trip.stats.events} events
      </p>
      {trip.summary && <p className="trip-summary">{trip.summary}</p>}
    </header>
  )
}
