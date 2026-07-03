import { useEffect, useState } from 'react'

/** Three copy-paste starters from the friend prompt book (PRD §12). */
const PROMPTS = [
  "Where's Mike right now?",
  "Give me the 60-second recap of Mike's trip.",
  'Narrate Mike’s Tuesday like a nature documentary. He is the wildlife.',
]

interface TripIndexEntry {
  path: string
  name: string
  status: string
}

export function FooterPrompts({ currentTripPath }: { currentTripPath: string }) {
  const [copied, setCopied] = useState<number | null>(null)
  const [trips, setTrips] = useState<TripIndexEntry[]>([])

  // Optional tiny trip index — present for fixtures, harmless when absent.
  useEffect(() => {
    let cancelled = false
    fetch(`${import.meta.env.BASE_URL}fixtures/index.json`)
      .then((r) => (r.ok ? r.json() : null))
      .then((idx: { trips?: TripIndexEntry[] } | null) => {
        if (!cancelled && idx?.trips) setTrips(idx.trips)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const copy = async (text: string, i: number) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(i)
      setTimeout(() => setCopied(null), 1600)
    } catch {
      // clipboard unavailable — the text is selectable either way
    }
  }

  return (
    <footer className="site-footer">
      <section className="prompts">
        <h2>Ask your AI about this trip</h2>
        <p className="prompts-sub">Paste one of these into any assistant connected to the trip:</p>
        <ul className="prompt-list">
          {PROMPTS.map((p, i) => (
            <li key={i} className="prompt-item">
              <span className="prompt-text">“{p}”</span>
              <button type="button" className="copy-btn" onClick={() => copy(p, i)}>
                {copied === i ? 'Copied ✓' : 'Copy'}
              </button>
            </li>
          ))}
        </ul>
        <p className="connect-line">
          <a className="connect-link" href="#connect-your-ai" aria-describedby="connect-note">
            Connect your AI →
          </a>
          <span id="connect-note" className="connect-note">
            (MCP setup instructions coming with the server)
          </span>
        </p>
      </section>
      {trips.length > 1 && (
        <nav className="trip-switcher" aria-label="Other trips">
          <h2>Trips</h2>
          <ul>
            {trips.map((t) => (
              <li key={t.path}>
                {t.path === currentTripPath ? (
                  <span aria-current="page">{t.name}</span>
                ) : (
                  <a href={`?trip=${encodeURIComponent(t.path)}`}>{t.name}</a>
                )}
                {t.status === 'live' && <span className="switcher-live"> · live</span>}
              </li>
            ))}
          </ul>
        </nav>
      )}
      <p className="colophon">Every event on this page came off a phone in a pocket. Basemap © OpenFreeMap · OpenStreetMap contributors.</p>
    </footer>
  )
}
