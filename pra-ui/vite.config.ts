import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Chatbot backend (FastAPI)
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        // Required for SSE (Server-Sent Events) streaming to work through Vite proxy
        headers: {
          'Connection': 'keep-alive',
          'Cache-Control': 'no-cache',
        },
      },
      // Ramin's Data Ingestion Pipeline (Flask), used by the Ingest page.
      // "/dip/ingest-reference-doc" in the browser becomes
      // "http://127.0.0.1:6666/ingest-reference-doc" on his server.
      '/dip': {
        target: 'http://127.0.0.1:6666',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/dip/, ''),
        // Ingestion can take several minutes for a big document
        timeout: 600000,
        proxyTimeout: 600000,
      },
    },
  },
})