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
          // Sunucu değiştiren isteklerde aynı kökenli Origin ister; yalnızca Vite'in kendi kökeni yeniden yazılır,
          // başka her Origin olduğu gibi geçer ve sunucuda reddedilir.
          proxy.on('proxyReq', req => {
            const origin = req.getHeader('origin')
            if (origin === 'http://localhost:5173' || origin === 'http://127.0.0.1:5173') req.setHeader('origin', 'http://127.0.0.1:8787')
          })
        },
      },
    },
  },
})
