import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REFETCH_DELAYS_MS, type OwnerChange } from '../lib/ownerChanges'
import { useRefetchSchedule } from './useRefetchSchedule'

const START = Date.parse('2026-07-02T20:00:00.000Z')

const edit = (eventId: string, acceptedAt: number): OwnerChange => ({
  kind: 'text',
  eventId,
  text: 'Corrected caption',
  from: 'Badge pickup',
  acceptedAt,
})

/** Renders the hook with a list of changes and one other time to start from, which a test can replace. */
function schedule(initial: OwnerChange[], publishedAt: number | null = null) {
  const refetch = vi.fn<(scheduledAt: number) => void>()
  const initialProps: { changes: OwnerChange[]; publishedAt?: number | null } = { changes: initial, publishedAt }
  const hook = renderHook(({ changes, publishedAt }) => useRefetchSchedule(changes, [null, publishedAt ?? null], refetch), {
    initialProps,
  })
  return { refetch, ...hook }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useRefetchSchedule', () => {
  it('fetches once at each delay after the newest change', () => {
    const { refetch } = schedule([edit('photo', START)])
    let elapsed = 0
    for (const delay of REFETCH_DELAYS_MS) {
      vi.advanceTimersByTime(delay - elapsed - 1)
      const before = refetch.mock.calls.length
      vi.advanceTimersByTime(1)
      elapsed = delay
      expect(refetch.mock.calls.length).toBe(before + 1)
      expect(refetch).toHaveBeenLastCalledWith(START + delay)
    }
    expect(refetch).toHaveBeenCalledTimes(REFETCH_DELAYS_MS.length)
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch).toHaveBeenCalledTimes(REFETCH_DELAYS_MS.length)
  })

  it('does nothing without changes', () => {
    const { refetch } = schedule([])
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch).not.toHaveBeenCalled()
  })

  it('stops when no change is waiting', () => {
    const { refetch, rerender } = schedule([edit('photo', START)])
    vi.advanceTimersByTime(REFETCH_DELAYS_MS[0] ?? 0)
    expect(refetch).toHaveBeenCalledTimes(1)
    rerender({ changes: [] })
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it('keeps its schedule while the newest change is still waiting', () => {
    const older = edit('note', START - 1_000)
    const newest = edit('photo', START)
    const { refetch, rerender } = schedule([older, newest])
    vi.advanceTimersByTime(REFETCH_DELAYS_MS[0] ?? 0)
    rerender({ changes: [newest] })
    vi.advanceTimersByTime((REFETCH_DELAYS_MS[1] ?? 0) - (REFETCH_DELAYS_MS[0] ?? 0))
    expect(refetch.mock.calls.map(([at]) => at)).toEqual([
      START + (REFETCH_DELAYS_MS[0] ?? 0),
      START + (REFETCH_DELAYS_MS[1] ?? 0),
    ])
  })

  it('starts over from a time after the newest change, such as that of a lost answer', () => {
    const { refetch, rerender } = schedule([edit('photo', START)])
    vi.advanceTimersByTime(30_000)
    const calls = refetch.mock.calls.length
    rerender({ changes: [edit('photo', START)], publishedAt: START + 30_000 })
    vi.advanceTimersByTime(REFETCH_DELAYS_MS[0] ?? 0)
    expect(refetch.mock.calls.slice(calls).map(([at]) => at)).toEqual([START + 30_000 + (REFETCH_DELAYS_MS[0] ?? 0)])
  })

  it('starts over from a newer change', () => {
    const { refetch, rerender } = schedule([edit('photo', START)])
    vi.advanceTimersByTime(30_000)
    const calls = refetch.mock.calls.length
    const newer = edit('note', START + 30_000)
    rerender({ changes: [edit('photo', START), newer] })
    vi.advanceTimersByTime(REFETCH_DELAYS_MS[0] ?? 0)
    expect(refetch.mock.calls.slice(calls).map(([at]) => at)).toEqual([START + 30_000 + (REFETCH_DELAYS_MS[0] ?? 0)])
  })

  it('fetches after a Re-publish with no change waiting', () => {
    const { refetch } = schedule([], START)
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch.mock.calls.map(([at]) => at)).toEqual(REFETCH_DELAYS_MS.map((delay) => START + delay))
  })

  it('goes on after a Re-publish once a newer change is settled', () => {
    const { refetch, rerender } = schedule([edit('photo', START + 1_000)], START)
    vi.advanceTimersByTime(1_000 + (REFETCH_DELAYS_MS[0] ?? 0))
    expect(refetch.mock.calls.map(([at]) => at)).toEqual([START + 1_000 + (REFETCH_DELAYS_MS[0] ?? 0)])
    rerender({ changes: [], publishedAt: START })
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch.mock.calls.slice(1).map(([at]) => at)).toEqual(
      REFETCH_DELAYS_MS.slice(1).map((delay) => START + delay),
    )
  })

  it('uses the newest refetch callback without starting over', () => {
    const first = vi.fn<(scheduledAt: number) => void>()
    const second = vi.fn<(scheduledAt: number) => void>()
    const changes = [edit('photo', START)]
    const { rerender } = renderHook(({ refetch }) => useRefetchSchedule(changes, [], refetch), {
      initialProps: { refetch: first },
    })
    vi.advanceTimersByTime(1_000)
    rerender({ refetch: second })
    vi.advanceTimersByTime((REFETCH_DELAYS_MS[0] ?? 0) - 1_000)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith(START + (REFETCH_DELAYS_MS[0] ?? 0))
  })

  it('clears its timers on unmount', () => {
    const { refetch, unmount } = schedule([edit('photo', START)])
    expect(vi.getTimerCount()).toBe(REFETCH_DELAYS_MS.length)
    unmount()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(10 * 60_000)
    expect(refetch).not.toHaveBeenCalled()
  })
})
