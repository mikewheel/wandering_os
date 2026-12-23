import { act } from '@testing-library/react'
import { vi } from 'vitest'
import { CONFIRM_DELAY_MS } from './components/ConfirmDialog'

/** Passes the time in which a confirmation that just opened takes no confirm press. The test fakes setTimeout. */
export function waitToConfirm(): void {
  act(() => {
    vi.advanceTimersByTime(CONFIRM_DELAY_MS)
  })
}
