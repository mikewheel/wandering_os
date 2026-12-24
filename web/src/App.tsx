import { useEffect, useMemo, useRef, useState } from 'react'
import { AtlasView } from './components/AtlasView'
import { EventCard, type OwnerAction } from './components/EventCard'
import { FooterPrompts } from './components/FooterPrompts'
import { HeaderIntro } from './components/HeaderIntro'
import { LivePill, StalenessBanner } from './components/LiveStatus'
import { MapView } from './components/MapView'
import { DeleteEventDialog, EditEventDialog } from './components/OwnerEdit'
import { InsertComposer, loadOwnerToken, OwnerGear, storeOwnerToken } from './components/OwnerMode'
import { TimelineScrubber } from './components/TimelineScrubber'
import { TripLoadError, type ShowTrip } from './components/TripLoadError'
import { MAP_STYLE_KEY, readConfig, type ViewerConfig } from './config'
import { useBrushLink } from './hooks/useBrushLink'
import type { DialogHost } from './hooks/useDialogRequest'
import { useOwnerDialogs, type OwnerDialog } from './hooks/useOwnerDialogs'
import { useRefetchSchedule } from './hooks/useRefetchSchedule'
import { focusHolder, nothingHasFocus } from './lib/focusTrap'
import { formatDayTime } from './lib/format'
import { mappedActiveIndex } from './lib/liveFeed'
import type { MapPort } from './lib/mapPort'
import { resolveTripAssets } from './lib/media'
import { goesBetween, midpointIso } from './lib/owner'
import {
  UP_TO_DATE_STATUS,
  acceptedStatus,
  applyChanges,
  catchUpStatus,
  changeTarget,
  recordChange,
  repliesTo,
  replaces,
  settle,
  unshownStatus,
  type OwnerChange,
  type Unshown,
} from './lib/ownerChanges'
import { eventName } from './lib/ownerRules'
import { tripIdFromPath } from './lib/republish'
import { isEffectivelyLive, stalenessMessage } from './lib/staleness'
import type { Ev, LiveInfo, TripData } from './types'

const POLL_MS = 30_000
/** How long "The public page is up to date." stays in the owner status line. */
const UP_TO_DATE_MS = 8_000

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

type InsertAction = Extract<OwnerAction, { kind: 'insert' }>

/** The time that a note inserted into a gap gets. */
const noteTime = ({ before, after }: InsertAction): string => midpointIso(before.t, after.t)

/** Whether an insert's note goes into the gap between two events, which can be others than it was written for. */
const goesInto = (action: OwnerAction, before: Ev, after: Ev): boolean =>
  action.kind === 'insert' && goesBetween(noteTime(action), before, after)

/** The dialog of a card's button. An insert goes by the time of its note, since the events beside a gap change. */
const dialogKey = (action: OwnerAction): string =>
  `${action.kind} ${action.kind === 'insert' ? noteTime(action) : action.event.id}`

interface ViewerProps {
  initial: TripData
  initialLive: LiveInfo | null
  config: ViewerConfig
  /** What the owner's status line says first. */
  initialStatus: string
}

function Viewer({ initial, initialLive, config, initialStatus }: ViewerProps) {
  // The last data.json fetched, and the owner's accepted changes it may not
  // show yet. The page shows the two combined (lib/ownerChanges.ts).
  const [data, setData] = useState(initial)
  const [changes, setChanges] = useState<readonly OwnerChange[]>([])
  const view = useMemo(() => applyChanges(data, changes), [data, changes])
  const events = view.events
  const [liveInfo, setLiveInfo] = useState(initialLive)
  const [now, setNow] = useState(() => Date.now())
  const [ownerToken, setOwnerToken] = useState<string | null>(() => loadOwnerToken())
  const dialogs = useOwnerDialogs(dialogKey)
  // The status line speaks for the last change, and else for the changes that
  // left the page before the public file showed them.
  const [ownerStatus, setOwnerStatus] = useState(initialStatus)
  const [unshown, setUnshown] = useState<Unshown>({ expired: [], unmoved: [], checked: true })
  // What the gear's trip actions have to say while its panel is closed.
  const [tripStatus, setTripStatus] = useState('')
  // When the API accepted the last Re-publish from the gear.
  const [publishedAt, setPublishedAt] = useState<number | null>(null)
  // The trip is deleted, from the gear or before. The page keeps what it shows, to read, and stops being the owner's.
  const [tripDeleted, setTripDeleted] = useState(false)
  // The last wish to focus the card once a dialog has closed: in any case, or when no control has the focus.
  const [cardFocus, setCardFocus] = useState<{ always: boolean } | null>(null)
  const cardRef = useRef<HTMLElement>(null)
  // The trip map's style, after any basemap switch: the place picker opens on it.
  const [mapStyle, setMapStyle] = useState(config.styleUrl)

  // Best available "last heard from" signal. When live.json 404s, liveInfo is
  // null and lastEventAt is undefined — fall back to trip.endedAt, then the last
  // event's timestamp — so the staleness ceiling still applies (PRD §9.3).
  const lastActivityIso =
    liveInfo?.lastEventAt ??
    data.trip.endedAt ??
    (events.length ? events[events.length - 1]!.t : null)
  const isLive = !tripDeleted && isEffectivelyLive(liveInfo?.status ?? data.trip.status, lastActivityIso, now)
  const portRef = useRef<MapPort | null>(null)
  const brush = useBrushLink(events, isLive, portRef)

  const brushRef = useRef(brush)
  brushRef.current = brush
  // The events on screen, which brush.state.activeIndex points into.
  const shownRef = useRef(events)
  shownRef.current = events
  // The newest data and changes, ahead of the render that shows them.
  const dataRef = useRef(data)
  const changesRef = useRef(changes)
  const unshownRef = useRef(unshown)
  const isLiveRef = useRef(isLive)
  isLiveRef.current = isLive
  const tripDeletedRef = useRef(tripDeleted)
  const fetches = useRef({ started: 0, applied: 0 })

  /**
   * Shows new data and changes. The selected event stays selected wherever it
   * moved, and when it is gone the next event still in the list shows.
   * `select` picks an event instead. A control that leaves the page, such as a
   * button of the card or a marker, hands its focus to the card.
   */
  const commit = (nextData: TripData, nextChanges: readonly OwnerChange[], live: boolean, select?: string) => {
    if (focusHolder(cardRef.current?.closest('.viewer')) === 'part') setCardFocus({ always: false })
    dataRef.current = nextData
    changesRef.current = nextChanges
    setData(nextData)
    setChanges(nextChanges)
    const nextEvents = applyChanges(nextData, nextChanges).events
    const { state, sync, nav } = brushRef.current
    sync(nextEvents.length, mappedActiveIndex(shownRef.current, nextEvents, state.activeIndex), live)
    const selected = select === undefined ? -1 : nextEvents.findIndex((e) => e.id === select)
    if (selected !== -1) nav(selected, 'card')
  }

  const commitUnshown = (next: Unshown) => {
    unshownRef.current = next
    setUnshown(next)
  }

  /**
   * Loads data.json again, with live.json on a live trip, and shows the trip,
   * route, stays and events it holds. The owner's changes it shows settle,
   * those that had left the page unshown too. A change it has not shown in
   * time leaves the page, also when the load fails. `scheduledAt` is when the
   * refetch schedule planned this load.
   */
  const refresh = async (scheduledAt = 0) => {
    const seq = ++fetches.current.started
    const base = `${import.meta.env.BASE_URL}${config.tripPath}`
    let fetched: TripData | null = null
    let live: LiveInfo | null = null
    try {
      if (isLiveRef.current) {
        ;[fetched, live] = await Promise.all([fetchTrip(base), fetchJson<LiveInfo>(`${base}/live.json`)])
      } else {
        fetched = await fetchTrip(base)
      }
    } catch {
      // Unreachable mid-trip is a story the staleness banner tells, not an error.
      fetched = null
    }
    // An older load that answers late must not undo a newer one, and none counts once the trip is deleted.
    if (tripDeletedRef.current || seq < fetches.current.applied) return
    fetches.current.applied = seq
    const before = [...unshownRef.current.expired, ...unshownRef.current.unmoved]
    const result = settle([...before, ...changesRef.current], fetched, Math.max(Date.now(), scheduledAt))
    const { pending, expired, unmoved } = result
    const oneMore = [...expired, ...unmoved].some((change) => !before.includes(change))
    if (fetched) {
      if (live) setLiveInfo(live)
      commit(fetched, pending, live ? live.status === 'live' : brushRef.current.state.live)
    } else if (oneMore) {
      commit(dataRef.current, pending, brushRef.current.state.live)
    }
    // A failed load says nothing of the changes that had left before it.
    if (fetched || oneMore) commitUnshown({ expired, unmoved, checked: fetched !== null })
    const status = oneMore ? '' : catchUpStatus(result)
    if (status !== null) setOwnerStatus(status)
  }
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh

  // Live mode (PRD §9.3): poll every 30 s, keep the brush anchored.
  useEffect(() => {
    if (!isLive) return
    const id = setInterval(() => {
      setNow(Date.now())
      void refreshRef.current()
    }, POLL_MS)
    return () => clearInterval(id)
  }, [isLive])

  // After an owner change, until the public file shows it, after a Re-publish,
  // and after a request whose answer was lost, as the file may show its change.
  // On an archived trip these are the only loads after the first.
  useRefetchSchedule(
    tripDeleted ? [] : changes,
    tripDeleted ? [] : [publishedAt, dialogs.unansweredAt],
    (scheduledAt) => void refreshRef.current(scheduledAt),
  )

  useEffect(() => {
    if (ownerStatus !== UP_TO_DATE_STATUS) return
    const id = setTimeout(() => setOwnerStatus(''), UP_TO_DATE_MS)
    return () => clearTimeout(id)
  }, [ownerStatus])

  // Runs after the closing dialog has handed focus back, so the card keeps it.
  // The owner can have scrolled on since they closed the dialog, so only a
  // dialog that was on the screen scrolls the page to the card.
  useEffect(() => {
    if (cardFocus && (cardFocus.always || nothingHasFocus())) {
      cardRef.current?.focus({ preventScroll: !cardFocus.always })
    }
  }, [cardFocus])

  useEffect(() => {
    document.title = `${view.trip.name} — Wandering OS`
  }, [view.trip.name])

  const { t0, t1 } = useMemo(() => {
    const start = Date.parse(data.trip.startedAt)
    let end = start
    for (const e of events) end = Math.max(end, Date.parse(e.t))
    for (const s of data.stays) end = Math.max(end, Date.parse(s.end))
    if (data.trip.endedAt) end = Math.max(end, Date.parse(data.trip.endedAt))
    if (liveInfo?.lastEventAt) end = Math.max(end, Date.parse(liveInfo.lastEventAt))
    return { t0: start, t1: end }
  }, [data, events, liveInfo])

  const pendingIds = useMemo(() => new Set(changes.map(changeTarget)), [changes])

  const staleMsg = isLive && liveInfo ? stalenessMessage(liveInfo.lastEventAt, now) : null

  const onToken = (t: string | null) => {
    storeOwnerToken(t)
    setOwnerToken(t)
    if (!t) dialogs.clear()
  }

  /**
   * Opens the dialog for a card's owner button. A live page stops following,
   * as it does when a recording plays, so a poll does not replace the card
   * the dialog was opened from. A gap shows the insert that was kept with a
   * note that goes into it.
   */
  const openOwnerDialog = (action: OwnerAction) => {
    brush.hold()
    const kept =
      action.kind === 'insert' &&
      dialogs.dialogs.find((dialog) => goesInto(dialog.action, action.before, action.after))
    if (!kept || !dialogs.resume(kept.key)) dialogs.open(action)
  }

  /**
   * The API accepted owner changes, the ones one Save made: show them now,
   * and say so. An inserted note is selected, and `commit` keeps a moved
   * event selected at its new place in the list. The map eases to a new
   * place it does not show. When the dialog was closed before, the owner can
   * be anywhere on the page, so the selection, the map and the focus stay.
   */
  const accept = (accepted: readonly OwnerChange[], key: string) => {
    const last = accepted.at(-1)
    const onScreen = dialogs.isShown(key)
    dialogs.close(key)
    if (!last || tripDeletedRef.current) return
    const { expired, unmoved, checked } = unshownRef.current
    const left = [...expired, ...unmoved]
    const nextChanges = accepted.reduce((next, change) => recordChange(next, change, left), changesRef.current)
    const stands = (older: OwnerChange) => !accepted.some((change) => replaces(change, older))
    commitUnshown({ expired: expired.filter(stands), unmoved: unmoved.filter(stands), checked })
    const inserted = accepted.find((change) => change.kind === 'insert')
    const select = onScreen && inserted ? changeTarget(inserted) : undefined
    commit(dataRef.current, nextChanges, brushRef.current.state.live, select)
    setOwnerStatus(acceptedStatus(last))
    // A deleted card takes its buttons with it, and an inserted note is new.
    // After an edit the card takes the focus only when no control has it (`hostOf`).
    const cardChanges = accepted.some((change) => change.kind === 'delete' || change.kind === 'insert')
    if (onScreen) setCardFocus({ always: cardChanges })
    const placed = accepted.find((change) => change.kind === 'place')
    const port = portRef.current
    if (onScreen && placed?.kind === 'place' && placed.coords && port && !port.contains(placed.coords)) {
      port.easeTo(placed.coords)
    }
  }
  const onTripDeleted = () => {
    // The owner's buttons under the card go, and so does an open dialog.
    if (focusHolder(cardRef.current?.parentElement)) setCardFocus({ always: false })
    tripDeletedRef.current = true
    setTripDeleted(true)
    dialogs.clear()
  }

  const shownEvent = (id: string) => events.find((e) => e.id === id)
  /** Whether a button on the page leads back to the dialog of an action. */
  const isOffered = (action: OwnerAction): boolean =>
    action.kind === 'insert'
      ? events.some((after, i) => i > 0 && goesInto(action, events[i - 1]!, after))
      : shownEvent(action.event.id) !== undefined
  const changeStatus = tripDeleted ? '' : ownerStatus || (unshownStatus(unshown) ?? '')
  const ownerLines = [
    tripStatus,
    ...dialogs.linesOf(isOffered),
    changeStatus,
  ]

  /**
   * What a dialog takes from the page. The button that opened it leaves with
   * its event, which a later file can have again. The card takes the focus
   * when the dialog is done or off the screen and no control has it.
   */
  const hostOf = (dialog: OwnerDialog<OwnerAction>, subject: string, gone = false): DialogHost => {
    const host = dialogs.hostOf(dialog, subject)
    const onClose = () => {
      const onScreen = dialogs.isShown(dialog.key)
      host.onClose()
      if (gone || onScreen) setCardFocus({ always: false })
    }
    const onLeave = () => {
      host.onLeave()
      setCardFocus({ always: false })
    }
    return { ...host, onClose, onLeave }
  }

  const renderDialog = (dialog: OwnerDialog<OwnerAction>, token: string) => {
    const { key, action } = dialog
    const request = { apiBase: config.apiBase, token }
    if (action.kind === 'insert') {
      const { before, after } = action
      return (
        <InsertComposer
          key={key}
          {...request}
          {...hostOf(dialog, `the note at ${formatDayTime(noteTime(action))}`)}
          tripId={view.trip.id}
          tzOffsetMin={view.trip.tzOffsetMin ?? null}
          before={before}
          after={after}
          events={events}
          onAccepted={(change) => accept([change], key)}
        />
      )
    }
    const current = shownEvent(action.event.id)
    const event = current ?? action.event
    const host = hostOf(dialog, event.type === 'trip_start' ? "the trip's name" : eventName(event), !current)
    if (action.kind === 'edit') {
      // While the question of a delete is open, it says that the event has left the page.
      // A note from the edit dialog under it would open on top of it.
      const asked = dialogs.isShown(dialogKey({ kind: 'delete', event }))
      return (
        <EditEventDialog
          key={key}
          {...request}
          {...host}
          event={event}
          gone={!current && !asked}
          trip={view.trip}
          events={events}
          route={data.route}
          styleUrl={mapStyle}
          onAccepted={(changes) => accept(changes, key)}
          onDelete={() => dialogs.open({ kind: 'delete', event })}
        />
      )
    }
    // An edit dialog under the question has nothing to edit once the delete is sent, or the event has left.
    const closeEditDialog = () => {
      const edit = dialogKey({ kind: 'edit', event })
      if (dialogs.isShown(key) && dialogs.isShown(edit)) dialogs.close(edit)
    }
    return (
      <DeleteEventDialog
        key={key}
        {...request}
        {...host}
        event={event}
        gone={!current}
        replied={events.some((e) => repliesTo(e, event.id))}
        tripId={view.trip.id}
        onAccepted={(change) => {
          closeEditDialog()
          accept([change], key)
        }}
        onLeave={() => {
          closeEditDialog()
          host.onLeave()
        }}
        onClose={() => {
          if (!current) closeEditDialog()
          host.onClose()
        }}
      />
    )
  }

  return (
    <div className="viewer">
      <HeaderIntro
        trip={view.trip}
        live={isLive}
        ownerSlot={
          <OwnerGear
            token={ownerToken}
            onToken={onToken}
            tripId={view.trip.id}
            tripName={view.trip.name}
            ended={view.trip.status === 'archived'}
            onTripPublished={() => setPublishedAt(Date.now())}
            onTripDeleted={onTripDeleted}
            onTripStatus={setTripStatus}
            apiBase={config.apiBase}
          />
        }
      />
      <main className="stage">
        <section className="map-cell">
          <MapView
            route={data.route}
            stays={data.stays}
            events={events}
            activeIndex={brush.state.activeIndex}
            styleUrl={config.styleUrl}
            onMarkerClick={(i) => brush.nav(i, 'marker')}
            portRef={portRef}
            onStyleChange={setMapStyle}
          />
          {staleMsg && <StalenessBanner message={staleMsg} />}
        </section>
        <section className="card-cell" aria-label="Trip events">
          <EventCard
            events={events}
            activeIndex={brush.state.activeIndex}
            onNav={brush.nav}
            onHold={brush.hold}
            owner={ownerToken !== null && !tripDeleted}
            onOwnerAction={openOwnerDialog}
            pendingIds={pendingIds}
            cardRef={cardRef}
            status={ownerToken === null ? '' : ownerLines.filter((line) => line !== '').join('\n')}
          />
        </section>
      </main>
      <div className="timeline-row">
        <TimelineScrubber
          events={events}
          stays={data.stays}
          routeCount={data.route.coordinates.length}
          t0={t0}
          t1={t1}
          activeIndex={brush.state.activeIndex}
          onSelect={(i) => brush.nav(i, 'scrubber')}
        />
        {isLive && <LivePill following={brush.state.following} onJump={brush.jumpToLive} />}
      </div>
      <FooterPrompts currentTripPath={config.tripPath} mcpUrl={config.mcpUrl} />
      {ownerToken && dialogs.dialogs.map((dialog) => renderDialog(dialog, ownerToken))}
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
  // Why a delete sent from the load error failed, for the trip that comes back.
  const [failure, setFailure] = useState('')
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
    const tripId = tripIdFromPath(config.tripPath)
    const loadFailure = (
      <>
        <p className="kicker">Wandering OS</p>
        <p>{error}</p>
      </>
    )
    // A trip page offers owner mode here: after Unpublish this is the trip's own page.
    if (tripId !== null) {
      const reload = async (): Promise<ShowTrip> => {
        const { data, live } = await loadTrip(`${import.meta.env.BASE_URL}${config.tripPath}`)
        return (failed) => {
          document.title = `${data.trip.name} — Wandering OS`
          setError(null)
          setLoaded({ data, live })
          setAnnouncement(`${data.trip.name} is published again.`)
          setFailure(failed ?? '')
        }
      }
      return (
        <>
          {announcer}
          <TripLoadError
            tripId={tripId}
            apiBase={config.apiBase}
            reload={reload}
            hint={
              <p className="load-hint">
                Reload the page to try again, or see <a href={import.meta.env.BASE_URL}>all trips</a>.
              </p>
            }
          >
            {loadFailure}
          </TripLoadError>
        </>
      )
    }
    return (
      <div className="load-state" role="alert">
        {loadFailure}
        <p className="load-hint">
          Try <a href="?trip=fixtures/sf-archived">the archived fixture</a> or{' '}
          <a href="?trip=fixtures/sf-live">the live fixture</a>.
        </p>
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
      <Viewer
        key={config.tripPath}
        initial={loaded.data}
        initialLive={loaded.live}
        config={config}
        initialStatus={failure}
      />
    </>
  )
}
