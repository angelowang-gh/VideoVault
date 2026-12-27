import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig(() => {
  // Reuse the backend port override so `PORT=4000 npm run dev` proxies to the
  // server it actually started instead of a hardcoded 3001.
  const backend = `http://localhost:${process.env.PORT || 3001}`
  // xfwd makes the proxy append the real client address to X-Forwarded-For.
  // Without it, a `vite --host` session would make every LAN device's API
  // request look like it came from this machine's loopback connection, and
  // the backend's local-only gates would open for the whole network. The
  // backend (core/access.ts) unwinds exactly this header for loopback peers.
  const proxyTarget = { target: backend, xfwd: true }
  // Same reason, stated as a warning: `vite --host` is the "check the page on
  // my phone" shortcut, and with no access password set the LAN visitors now
  // fall back to an open gate for everything the password would protect.
  if (process.argv.includes('--host')) {
    console.warn('[vite] --host is set: the dev proxy exposes the app to the LAN. '
      + 'Set an access password in the app before letting others open this page.')
  }
  return {
    plugins: [react()],
    resolve: {
      alias: {
        // import.meta.dirname, not __dirname: Vite flags __dirname as
        // unsupported under the native config loader it plans to make the
        // default, and the engines field already requires Node 22.
        '@': path.resolve(import.meta.dirname, './src'),
      },
    },
    server: {
      proxy: {
        '/api': proxyTarget,
        '/video-stream': { ...proxyTarget },
        '/auth': { ...proxyTarget },
      },
    },
    build: {
      rollupOptions: {
        output: {
          // Vite 8 builds with Rolldown: the object form of manualChunks is
          // gone, so the framework and icon cache-splitting groups are
          // declared with codeSplitting.groups (test matches module ids).
          // Framework and icon code changes far less often than app code;
          // splitting it keeps a repeat visitor's browser cache valid across
          // deploys instead of re-downloading one 700 KB entry chunk every
          // build. pinyin-pro is not listed here: it is dynamic-imported and
          // becomes its own chunk.
          codeSplitting: {
            groups: [
              {
                name: 'react',
                test: /node_modules[\\/](?:react|react-dom|react-router|react-router-dom)[\\/]/,
                includeDependenciesRecursively: true,
              },
              {
                name: 'icons',
                test: /node_modules[\\/]lucide-react[\\/]/,
                includeDependenciesRecursively: true,
              },
            ],
          },
        },
      },
    },
  }
})