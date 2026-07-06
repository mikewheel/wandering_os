import { useEffect, useState } from 'react'
import { loadTripLinks, type TripLink } from '../lib/tripIndex'
import { formatDateRange } from '../lib/format'

/** Three copy-paste starters from the friend prompt book (PRD §12). */
const PROMPTS = [
  "Where's Mike right now?",
  "Give me the 60-second recap of Mike's trip.",
  'Narrate Mike’s Tuesday like a nature documentary. He is the wildlife.',
]

export interface FooterPromptsProps {
  currentTripPath: string
  /** Config override (?mcp= / VITE_MCP_URL); '' derives `<origin>/mcp`. */
  mcpUrl?: string
}

export function FooterPrompts({ currentTripPath, mcpUrl = '' }: FooterPromptsProps) {
  const [copied, setCopied] = useState<number | null>(null)
  const [trips, setTrips] = useState<TripLink[]>([])

  // The MCP server hangs off the same domain as the page (§12): /mcp.
  const mcpEndpoint = mcpUrl || `${window.location.origin}/mcp`
  const connectCmd = `claude mcp add --transport http wandering-os ${mcpEndpoint}`
  const CONNECT_IDX = PROMPTS.length

  // Published trips (trips/index.json, publisher-maintained) merged with the
  // committed fixtures index — either may be absent, the switcher just shrinks.
  useEffect(() => {
    let cancelled = false
    loadTripLinks(import.meta.env.BASE_URL)
      .then((links) => {
        if (!cancelled) setTrips(links)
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
        <div className="connect" id="connect-your-ai">
          <p className="connect-lead">
            Connect your AI: this trip is served over MCP, and reads are public — no token
            needed. One command in Claude Code:
          </p>
          <div className="connect-cmd">
            <code data-testid="connect-cmd">{connectCmd}</code>
            <button type="button" className="copy-btn" onClick={() => copy(connectCmd, CONNECT_IDX)}>
              {copied === CONNECT_IDX ? 'Copied ✓' : 'Copy'}
            </button>
          </div>
          <p className="connect-note">
            Any streamable-HTTP MCP client works — in Claude Desktop, add{' '}
            <code>{mcpEndpoint}</code> as a custom connector. Once connected, the prompts above
            also ship as slash commands.
          </p>
        </div>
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
                {t.startedAt && (
                  <span className="switcher-dates">
                    {' '}
                    · {formatDateRange(t.startedAt, t.endedAt ?? null)}
                  </span>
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
