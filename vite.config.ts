import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  root: 'src/web',
  plugins: [react(), tailwindcss()],
  build: { outDir: '../../dist/web', emptyOutDir: true },
  server: {
    // Sunucu değiştiren isteklerde aynı kökenli Origin ister; dev'de tarayıcı localhost:5173 yollar, bu yüzden yeniden yazılır.
    proxy: { '/api/': { target: 'http://127.0.0.1:8787', changeOrigin: true, headers: { Origin: 'http://127.0.0.1:8787' } } },
  },
})
