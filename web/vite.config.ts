import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { SECURITY_HEADERS } from './src/securityHeaders.ts'

export default defineConfig({
  // Absolute base: the shell deploys only at the bucket root, but CloudFront
  // rewrites /trips/<id>/ deep links to it — asset and fixture URLs must not
  // resolve relative to a trip path.
  base: '/',
  plugins: [react()],
  // The headers CloudFront sends, so the browser tests run under the site's
  // Content-Security-Policy. `npm run dev` sends none: React's live reload
  // runs an inline script.
  preview: { headers: SECURITY_HEADERS },
  build: {
    rollupOptions: {
      output: {
        // Keep the (large) map engine in its own cacheable chunk.
        manualChunks: (id: string) => (id.includes('maplibre-gl') ? 'maplibre' : undefined),
      },
    },
  },
})
