import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FooterPrompts } from './FooterPrompts'

// The component fetches an optional fixtures index on mount; keep it inert.
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('FooterPrompts', () => {
  it('renders the three §12 starter prompts with copy buttons', () => {
    render(<FooterPrompts currentTripPath="fixtures/sf-archived" />)
    expect(screen.getByText(/Where's Mike right now\?/)).toBeTruthy()
    expect(screen.getByText(/60-second recap/)).toBeTruthy()
    expect(screen.getByText(/nature documentary/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Copy' }).length).toBeGreaterThanOrEqual(4)
  })

  it('derives the MCP connect command from the page origin', () => {
    render(<FooterPrompts currentTripPath="fixtures/sf-archived" />)
    expect(screen.getByTestId('connect-cmd').textContent).toBe(
      `claude mcp add --transport http wandering-os ${window.location.origin}/mcp`,
    )
  })

  it('honours the mcpUrl config override', () => {
    render(
      <FooterPrompts
        currentTripPath="fixtures/sf-archived"
        mcpUrl="https://travel.michaelwheeler.ai/mcp"
      />,
    )
    expect(screen.getByTestId('connect-cmd').textContent).toBe(
      'claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp',
    )
  })
})
