import { act, render, screen, waitFor, within } from '@testing-library/react'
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

  describe('the list of trips', () => {
    const JAPAN = {
      id: 'jp-2026',
      name: 'Japan · Jul 2026',
      startedAt: '2026-07-01T09:00:00.000Z',
      endedAt: null,
      status: 'live',
      lastEventAt: new Date().toISOString(),
    }
    const SAMPLES = {
      trips: [
        { path: 'fixtures/sf-archived', name: 'SF · Jun 2026', status: 'archived' },
        { path: 'fixtures/sf-live', name: 'SF · Jul 2026', status: 'live' },
      ],
    }
    function serve(published: object[]) {
      const fetchFn = vi.fn(async (url: RequestInfo | URL) => ({
        ok: true,
        json: async () => (String(url).endsWith('trips/index.json') ? { trips: published } : SAMPLES),
      }))
      vi.stubGlobal('fetch', fetchFn)
      return fetchFn
    }
    const list = () => screen.findByRole('navigation', { name: 'Other trips' })
    const names = async () => within(await list()).getAllByRole('listitem').map((li) => li.textContent)

    it('holds the published trips and leaves out the sample trips', async () => {
      serve([JAPAN])
      render(<FooterPrompts currentTripPath="fixtures/sf-archived" />)

      // a live trip shows its running date range and the live badge
      expect(await names()).toEqual(['Japan · Jul 2026 · since Jul 1, 2026 · live'])
      const published = screen.getByRole('link', { name: 'Japan · Jul 2026' })
      expect(published.getAttribute('href')).toBe('?trip=trips%2Fjp-2026')
    })

    it('does not show on the page of the only published trip', async () => {
      const fetchFn = serve([JAPAN])
      render(<FooterPrompts currentTripPath="trips/jp-2026" />)

      await waitFor(() => expect(fetchFn).toHaveBeenCalled())
      await act(async () => {})
      expect(screen.queryByRole('navigation', { name: 'Other trips' })).toBeNull()
    })

    it('does not show on a trip page when the list of trips cannot be loaded', async () => {
      const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
        if (String(url).endsWith('trips/index.json')) throw new TypeError('Load failed')
        return { ok: true, json: async () => SAMPLES }
      })
      vi.stubGlobal('fetch', fetchFn)
      render(<FooterPrompts currentTripPath="trips/jp-2026" />)

      await waitFor(() => expect(fetchFn).toHaveBeenCalled())
      await act(async () => {})
      expect(screen.queryByRole('navigation', { name: 'Other trips' })).toBeNull()
    })

    it('holds the sample trips when no trip is published, the current one as plain text', async () => {
      serve([])
      render(<FooterPrompts currentTripPath="fixtures/sf-archived" />)

      expect(await names()).toEqual(['SF · Jun 2026', 'SF · Jul 2026 · live'])
      expect(screen.getByText('SF · Jun 2026').tagName).toBe('SPAN')
      expect(screen.getByRole('link', { name: 'SF · Jul 2026' })).toBeTruthy()
    })
  })
})
