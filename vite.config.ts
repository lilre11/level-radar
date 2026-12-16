import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  root: 'src/web',
  plugins: [react(), tailwindcss()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: {
    proxy: {
      '/api/': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
        configure: proxy => {
          // The server requires a same-origin Origin on mutating requests; only Vite's own origin is rewritten,
          // any other Origin passes through unchanged and is rejected by the server.
          proxy.on('proxyReq', req => {
            const origin = req.getHeader('origin')
            if (origin === 'http://localhost:5173' || origin === 'http://127.0.0.1:5173') req.setHeader('origin', 'http://127.0.0.1:8787')
          })
        },
      },
    },
  },
})
