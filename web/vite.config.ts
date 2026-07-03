import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // Relative base so the same build serves from / locally and /trips/<slug>/
  // (or /app/) behind CloudFront.
  base: './',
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
