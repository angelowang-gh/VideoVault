import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/error-boundary'
import { api, applyClientContext, guessLocalClient } from './lib/api'
import { warmPinyinWhenIdle } from './lib/pinyin'
import { captureInstallPrompt } from './lib/pwa-install'
import './index.css'

// Host-only capability comes from the server, not from the address the browser
// happens to use: reaching the host through its LAN IP is still the host. The
// verdict is applied before the first render so no host-only control flashes in
// (or stays hidden) for the wrong client. The wait is bounded: a stalled status
// call used to keep the page blank forever, so after 1.5 s the hostname guess
// takes over. The static skeleton in index.html paints immediately either way.
const BOOT_TIMEOUT_MS = 1500

async function start() {
  captureInstallPrompt()
  try {
    const version = await api.getLibraryVersion(AbortSignal.timeout(BOOT_TIMEOUT_MS))
    applyClientContext(version.local, version.capability, {
      hasPassword: version.hasPassword,
      dlnaEnabled: version.dlnaEnabled,
      bindLoopback: version.bindLoopback,
      lanTrusted: version.lanTrusted,
    })
  } catch {
    applyClientContext(guessLocalClient())
  }
  // React clears the container on first render, but removing the skeleton
  // explicitly keeps the hand-off deterministic across React versions.
  document.getElementById('boot')?.remove()
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  )
  // Pinyin search data is ~287 KB in its own async chunk and only needed once
  // the user types a Chinese query. It is asked for now — after the first
  // render, when the browser is idle — and never while the first screen is
  // still on its way.
  warmPinyinWhenIdle()
}

void start()

// App-shell service worker, production only — in dev it would fight vite's
// HMR. Registration must never break the app, hence the silent catch.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}