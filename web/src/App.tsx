import { useEffect, useMemo, useRef, useState } from 'react'
import { AtlasView } from './components/AtlasView'
import { EventCard } from './components/EventCard'
import { FooterPrompts } from './components/FooterPrompts'
import { HeaderIntro } from './components/HeaderIntro'
import { LivePill, StalenessBanner } from './components/LiveStatus'
import { MapView } from './components/MapView'
import { loadOwnerToken, OwnerGear, storeOwnerToken } from './components/OwnerMode'
import { TimelineScrubber } from './components/TimelineScrubber'
import { TripLoadError } from './components/TripLoadError'
import { MAP_STYLE_KEY, readConfig, type ViewerConfig } from './config'
import { useBrushLink } from './hooks/useBrushLink'
import { mappedActiveIndex } from './lib/liveFeed'
import type { MapPort } from './lib/mapPort'
import { resolveTripAssets } from './lib/media'
import { tripIdFromPath } from './lib/republish'
import { isEffectivelyLive, stalenessMessage } from './lib/staleness'
import type { LiveInfo, TripData } from './types'

const POLL_MS = 30_000

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-cache' })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return (await res.json()) as T
}

/** A trip's data.json, with asset paths resolved against the trip's directory `base`. */
async function fetchTrip(base: string): Promise<TripData> {
  return resolveTripAssets(await fetchJson<TripData>(`${base}/data.json`), `${base}/`)
}

/** What a trip page needs before it renders: data.json, and live.json when there is one. */
async function loadTrip(base: string): Promise<{ data: TripData; live: LiveInfo | null }> {
  const data = await fetchTrip(base)
  let live: LiveInfo | null = null
  try {
    live = await fetchJson<LiveInfo>(`${base}/live.json`)
  } catch {
    live = null // live.json is optional; trip.status carries the truth
  }
  return { data, live }
}

/** §4.7: the in-app Blog tab hands the owner token over as ?token= on first load. */
function adoptQueryToken(): void {
  const url = new URL(window.location.href)
  const token = url.searchParams.get('token')
  if (!token) return
  storeOwnerToken(token)
  url.searchParams.delete('token')
  history.replaceState(null, '', url.toString())
}

function Viewer({ initial, initialLive, config }: { initial: TripData; initialLive: LiveInfo | null; config: ViewerConfig }) {
  const [events, setEvents] = useState(initial.events)
  const [liveInfo, setLiveInfo] = useState(initialLive)
  const [now, setNow] = useState(() => Date.now())
  const [ownerToken, setOwnerToken] = useState<string | null>(() => loadOwnerToken())

  // Best available "last heard from" signal. When live.json 404s, liveInfo is
  // null and lastEventAt is undefined — fall back to trip.endedAt, then the last
  // event's timestamp — so the staleness ceiling still applies (PRD §9.3).
  const lastActivityIso =
    liveInfo?.lastEventAt ??
    initial.trip.endedAt ??
    (events.length ? events[events.length - 1]!.t : null)
  const isLive = isEffectivelyLive(liveInfo?.status ?? initial.trip.status, lastActivityIso, now)
  const portRef = useRef<MapPort | null>(null)
  const brush = useBrushLink(events, isLive, portRef)

  const brushRef = useRef(brush)
  brushRef.current = brush
  const eventsRef = useRef(events)
  eventsRef.current = events

  // Live mode (PRD §9.3): poll every 30 s, append, keep the brush anchored.
  // Archived trips never poll.
  useEffect(() => {
    if (!isLive) return
    const base = `${import.meta.env.BASE_URL}${config.tripPath}`
    const tick = async () => {
      setNow(Date.now())
      try {
        const [data, live] = await Promise.all([
          fetchTrip(base),
          fetchJson<LiveInfo>(`${base}/live.json`),
        ])
        const prev = eventsRef.current
        const mapped = mappedActiveIndex(prev, data.events, brushRef.current.state.activeIndex)
        setEvents(data.events)
        setLiveInfo(live)
        brushRef.current.sync(data.events.length, mapped, live.status === 'live')
      } catch {
        // unreachable mid-trip is a story the staleness banner tells, not an error
      }
    }
    const id = setInterval(tick, POLL_MS)
    return () => clearInterval(id)
  }, [isLive, config.tripPath])

  const { t0, t1 } = useMemo(() => {
    const start = Date.parse(initial.trip.startedAt)
    let end = start
    for (const e of events) end = Math.max(end, Date.parse(e.t))
    for (const s of initial.stays) end = Math.max(end, Date.parse(s.end))
    if (initial.trip.endedAt) end = Math.max(end, Date.parse(initial.trip.endedAt))
    if (liveInfo?.lastEventAt) end = Math.max(end, Date.parse(liveInfo.lastEventAt))
    return { t0: start, t1: end }
  }, [initial, events, liveInfo])

  const staleMsg = isLive && liveInfo ? stalenessMessage(liveInfo.lastEventAt, now) : null

  const onToken = (t: string | null) => {
    storeOwnerToken(t)
    setOwnerToken(t)
  }

  return (
    <div className="viewer">
      <HeaderIntro
        trip={initial.trip}
        live={isLive}
        ownerSlot={
          <OwnerGear
            token={ownerToken}
            onToken={onToken}
            tripId={initial.trip.id}
            apiBase={config.apiBase}
          />
        }
      />
      <main className="stage">
        <section className="map-cell">
          <MapView
            route={initial.route}
            stays={initial.stays}
            events={events}
            activeIndex={brush.state.activeIndex}
            styleUrl={config.styleUrl}
            onMarkerClick={(i) => brush.nav(i, 'marker')}
            portRef={portRef}
          />
          {staleMsg && <StalenessBanner message={staleMsg} />}
        </section>
        <section className="card-cell" aria-label="Trip events">
          <EventCard
            events={events}
            activeIndex={brush.state.activeIndex}
            onNav={brush.nav}
            onHold={brush.hold}
            trip={initial.trip}
            apiBase={config.apiBase}
            ownerToken={ownerToken}
          />
        </section>
      </main>
      <div className="timeline-row">
        <TimelineScrubber
          events={events}
          stays={initial.stays}
          routeCount={initial.route.coordinates.length}
          t0={t0}
          t1={t1}
          activeIndex={brush.state.activeIndex}
          onSelect={(i) => brush.nav(i, 'scrubber')}
        />
        {isLive && <LivePill following={brush.state.following} onJump={brush.jumpToLive} />}
      </div>
      <FooterPrompts currentTripPath={config.tripPath} mcpUrl={config.mcpUrl} />
    </div>
  )
}

/** The basemap switcher's persisted choice, if storage is available. */
function loadStoredStyle(): string | null {
  try {
    return localStorage.getItem(MAP_STYLE_KEY)
  } catch {
    return null
  }
}

export default function App() {
  const config = useMemo(() => {
    adoptQueryToken()
    return readConfig(
      window.location.search,
      import.meta.env,
      window.location.pathname,
      loadStoredStyle(),
    )
  }, [])
  const [loaded, setLoaded] = useState<{ data: TripData; live: LiveInfo | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Said when a trip comes back in place of its load error after Re-publish.
  const [announcement, setAnnouncement] = useState('')
  const isAtlas = config.mode === 'atlas'

  useEffect(() => {
    if (isAtlas) return // the atlas view does its own loading
    let cancelled = false
    const base = `${import.meta.env.BASE_URL}${config.tripPath}`
    ;(async () => {
      try {
        const { data, live } = await loadTrip(base)
        if (cancelled) return
        document.title = `${data.trip.name} — Wandering OS`
        setLoaded({ data, live })
      } catch (e) {
        if (!cancelled) {
          setError(
            `Couldn't load “${config.tripPath}” — ${e instanceof Error ? e.message : String(e)}`,
          )
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [config, isAtlas])

  // '/' with nothing selecting a trip = the public homepage atlas (PRD §9.7).
  if (isAtlas) return <AtlasView config={config} />

  // The first child on both the error screen of a trip and the trip, so the
  // element stays put when one replaces the other and screen readers hear it.
  const announcer = (
    <p className="visually-hidden" role="status" data-testid="trip-announcer">
      {announcement}
    </p>
  )

  if (error) {
    const failure = (
      <>
        <p className="kicker">Wandering OS</p>
        <p>{error}</p>
        <p className="load-hint">
          Try <a href="?trip=fixtures/sf-archived">the archived fixture</a> or{' '}
          <a href="?trip=fixtures/sf-live">the live fixture</a>.
        </p>
      </>
    )
    // A trip page offers owner mode here: after Unpublish this is the trip's own page.
    const tripId = tripIdFromPath(config.tripPath)
    if (tripId !== null) {
      const reload = async () => {
        const { data, live } = await loadTrip(`${import.meta.env.BASE_URL}${config.tripPath}`)
        document.title = `${data.trip.name} — Wandering OS`
        setError(null)
        setLoaded({ data, live })
        setAnnouncement(`${data.trip.name} is published again.`)
      }
      return (
        <>
          {announcer}
          <TripLoadError tripId={tripId} apiBase={config.apiBase} reload={reload}>
            {failure}
          </TripLoadError>
        </>
      )
    }
    return (
      <div className="load-state" role="alert">
        {failure}
      </div>
    )
  }
  if (!loaded) {
    return (
      <div className="load-state" aria-busy="true">
        <p className="kicker">Wandering OS</p>
        <p>Loading trip…</p>
      </div>
    )
  }
  return (
    <>
      {announcement !== '' ? announcer : null}
      <Viewer key={config.tripPath} initial={loaded.data} initialLive={loaded.live} config={config} />
    </>
  )
}
