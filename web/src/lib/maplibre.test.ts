import { expect, it, vi } from 'vitest'

vi.mock('maplibre-gl', () => ({ setWorkerUrl: vi.fn() }))
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url', () => ({
  default: '/assets/maplibre-gl-worker.js',
}))
vi.mock('maplibre-gl/dist/maplibre-gl.css', () => ({}))

it('hands MapLibre the URL of its worker file once, on import', async () => {
  const { maplibregl } = await import('./maplibre')
  await import('./maplibre')

  expect(maplibregl.setWorkerUrl).toHaveBeenCalledExactlyOnceWith('/assets/maplibre-gl-worker.js')
})
