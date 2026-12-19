import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FooterPrompts } from './FooterPrompts'

// The component fetches the optional trip indexes on mount; keep them inert.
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

  it('lists published trips from trips/index.json ahead of the fixtures', async () => {
    const publishedIndex = {
      trips: [
        {
          id: 'jp-2026',
          name: 'Japan · Jul 2026',
          startedAt: '2026-07-01T09:00:00.000Z',
          endedAt: null,
          status: 'live',
          lastEventAt: new Date().toISOString(),
        },
      ],
    }
    const fixturesIndex = {
      trips: [{ path: 'fixtures/sf-archived', name: 'SF · Jun 2026', status: 'archived' }],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: RequestInfo | URL) => ({
        ok: true,
        json: async () =>
          String(url).endsWith('trips/index.json') ? publishedIndex : fixturesIndex,
      })),
    )

    render(<FooterPrompts currentTripPath="fixtures/sf-archived" />)

    const published = await screen.findByRole('link', { name: 'Japan · Jul 2026' })
    expect(published.getAttribute('href')).toBe('?trip=trips%2Fjp-2026')
    // the live published trip shows its running date range and the live badge
    expect(published.parentElement!.textContent).toContain('since Jul 1, 2026')
    expect(published.parentElement!.textContent).toContain('· live')
    // the current fixture trip is still present, as unlinked current-page text
    expect(screen.getByText('SF · Jun 2026').tagName).toBe('SPAN')

    const names = screen
      .getAllByRole('listitem')
      .map((li) => li.textContent)
      .filter((t) => t?.includes('Japan') || t?.includes('SF'))
    expect(names[0]).toContain('Japan')
  })
})
