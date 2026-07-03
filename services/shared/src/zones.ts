import { z } from 'zod'
import { haversineMeters } from './geo.js'

/**
 * Privacy zones are permanent scrub filters (PRD §4.6): enforced at client
 * capture-drop, publisher, MCP, and live.json. Server layers always use the
 * server copy so scrubbing is retroactive.
 */
export const zoneSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  center: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
  }),
  radiusM: z.number().positive().default(400),
  kind: z.enum(['home', 'lodging']),
})
export type PrivacyZone = z.infer<typeof zoneSchema>

export const zoneListSchema = z.object({ zones: z.array(zoneSchema) })

/** Boundary counts as inside — the scrub errs private. */
export function pointInZone(lat: number, lon: number, zone: PrivacyZone): boolean {
  return haversineMeters(lat, lon, zone.center.lat, zone.center.lon) <= zone.radiusM
}

export function pointInAnyZone(lat: number, lon: number, zones: PrivacyZone[]): boolean {
  return zones.some((zone) => pointInZone(lat, lon, zone))
}
