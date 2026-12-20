import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "docs",
  },
  worker: { format: 'es' },
  server: {
    port: 17177,
  },
})
