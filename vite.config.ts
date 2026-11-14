import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig(() => {
  // Reuse the backend port override so `PORT=4000 npm run dev` proxies to the
  // server it actually started instead of a hardcoded 3001.
  const backend = `http://localhost:${process.env.PORT || 3001}`
  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      proxy: {
        '/api': backend,
        '/video-stream': backend,
        '/auth': backend,
      },
    },
    build: {
      rollupOptions: {
        output: {
          // Framework and icon code changes far less often than app code; splitting
          // it keeps a repeat visitor's browser cache valid across deploys instead
          // of re-downloading one 700 KB entry chunk every build. pinyin-pro is
          // not listed here: it is dynamic-imported and becomes its own chunk.
          manualChunks: {
            react: ['react', 'react-dom', 'react-router-dom'],
            icons: ['lucide-react'],
          },
        },
      },
    },
  }
})