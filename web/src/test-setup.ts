// RTL only auto-registers its cleanup when a global `afterEach` exists; we run
// vitest without globals, so register it explicitly — a leaked mount keeps its
// window listeners and poisons the next test's keyboard events.
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

afterEach(cleanup)
