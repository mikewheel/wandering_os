/**
 * Brush-link core (PRD §9.5): ONE source of truth — `activeIndex`.
 *
 * All five writers (card nav, marker clicks, scrubber, hashchange deep links,
 * live-follow) funnel into this pure reducer; every surface (card, markers,
 * scrubber cursor, URL hash, camera) renders from its state. Live-follow
 * semantics (PRD §9.3): while `following`, the head event is active and
 * appended events advance it; any manual nav away from the head detaches
 * (time-traveling), and so does `hold`, which a voice note or video sends
 * when it starts playing, and an owner dialog when it opens from the card,
 * so that the next poll does not replace the card;
 * `jumpToLive` — or navigating back onto the head from another card —
 * reattaches. A nav onto the card already shown changes nothing, so a held
 * card stays held.
 */

export type NavSource = 'card' | 'marker' | 'scrubber' | 'hash' | 'live'

export interface BrushState {
  activeIndex: number
  count: number
  live: boolean
  following: boolean
}

export type BrushAction =
  /** Manual writers: card nav / marker click / scrubber / hashchange. */
  | { kind: 'nav'; index: number; source: NavSource }
  /**
   * A fetch or an owner change replaced the event list: its length, and where
   * the active event went, or the next one still in the list when it is gone.
   * Null when no later event is left.
   */
  | { kind: 'sync'; count: number; mappedIndex: number | null; live: boolean }
  /** The "◉ Jump to live" chip. */
  | { kind: 'jumpToLive' }
  /** A player on the active card started, or an owner dialog opened from it: stop following and keep the card. */
  | { kind: 'hold' }

const clamp = (i: number, count: number): number => Math.max(0, Math.min(count - 1, i))

export function initialBrush(count: number, live: boolean, deepLinkIndex: number | null): BrushState {
  const head = Math.max(0, count - 1)
  const activeIndex = deepLinkIndex !== null ? clamp(deepLinkIndex, count) : live ? head : 0
  return { activeIndex, count, live, following: live && activeIndex === head }
}

export function brushReducer(s: BrushState, a: BrushAction): BrushState {
  switch (a.kind) {
    case 'nav': {
      const activeIndex = clamp(a.index, s.count)
      if (activeIndex === s.activeIndex) return s
      return { ...s, activeIndex, following: s.live && activeIndex === s.count - 1 }
    }
    case 'sync': {
      const count = Math.max(0, a.count)
      const following = s.following && a.live
      const activeIndex = following
        ? Math.max(0, count - 1)
        : clamp(a.mappedIndex ?? s.activeIndex, count)
      return { activeIndex, count, live: a.live, following }
    }
    case 'jumpToLive':
      return { ...s, activeIndex: Math.max(0, s.count - 1), following: s.live }
    case 'hold':
      return s.following ? { ...s, following: false } : s
  }
}
