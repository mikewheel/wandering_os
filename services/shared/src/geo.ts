const EARTH_RADIUS_M = 6_371_008.8 // IUGG mean radius

const rad = (deg: number): number => (deg * Math.PI) / 180

/** The precision the public sees of a coordinate: six decimals, about 0.1 m. */
export const round6 = (x: number): number => Math.round(x * 1e6) / 1e6

/** Great-circle distance in meters — the writer-computed `TRACK {meters}` edge weight (PRD §6.1). */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = rad(lat2 - lat1)
  const dLon = rad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a))
}
