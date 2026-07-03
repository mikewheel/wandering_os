export interface RateLimiter {
  /** Record one request for `key`; false = over the limit (HTTP 429). */
  allow(key: string): boolean
}

/**
 * Fixed-window in-memory limiter — the §16.7 kill switch #4 ("rate-limit
 * friend tokens at the MCP λ"). Known limitation: state is per Lambda
 * container, so the effective ceiling is limit × concurrent containers and it
 * resets on cold start. Fine for a kill switch; not billing-grade metering.
 */
export function createRateLimiter(
  limitPerHour: number,
  now: () => number = Date.now,
): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>()
  return {
    allow(key) {
      const t = now()
      const window = windows.get(key)
      if (!window || t - window.start >= 3_600_000) {
        windows.set(key, { start: t, count: 1 })
        return limitPerHour >= 1
      }
      window.count += 1
      return window.count <= limitPerHour
    },
  }
}
