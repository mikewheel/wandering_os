/**
 * The thin seam between the brush-link hook and MapLibre: the invariant tests
 * (PRD §15, web row) run against a fake of this — no WebGL required.
 */
export interface MapPort {
  /** Ease the camera to center, preserving zoom (450 ms, PRD §9.5). */
  easeTo(center: [number, number]): void
  /** Is this coordinate inside the current viewport? */
  contains(center: [number, number]): boolean
}
