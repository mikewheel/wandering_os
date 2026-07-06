import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // Absolute base: the shell deploys only at the bucket root, but CloudFront
  // rewrites /trips/<id>/ deep links to it — asset and fixture URLs must not
  // resolve relative to a trip path.
  base: '/',
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Keep the (large) map engine in its own cacheable chunk.
        manualChunks: (id: string) => (id.includes('maplibre-gl') ? 'maplibre' : undefined),
      },
    },
  },
})
