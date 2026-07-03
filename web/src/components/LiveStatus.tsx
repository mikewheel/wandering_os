/** Live-mode chrome (PRD §9.3): the following pill, the reattach chip, and the staleness story. */

export function LivePill({ following, onJump }: { following: boolean; onJump: () => void }) {
  return following ? (
    <span className="live-pill" data-testid="live-pill">
      <span className="live-dot" aria-hidden="true" />
      LIVE · following
    </span>
  ) : (
    <button type="button" className="live-chip" data-testid="jump-to-live" onClick={onJump}>
      ◉ Jump to live
    </button>
  )
}

export function StalenessBanner({ message }: { message: string }) {
  return (
    <p className="staleness-banner" data-testid="staleness-banner">
      {message}
    </p>
  )
}
