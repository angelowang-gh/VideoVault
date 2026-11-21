import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/error-boundary'
import { api, applyClientContext, guessLocalClient } from './lib/api'
import { captureInstallPrompt } from './lib/pwa-install'
import './index.css'

// Host-only capability comes from the server, not from the address the browser
// happens to use: reaching the host through its LAN IP is still the host. The
// verdict is applied before the first render so no host-only control flashes in
// (or stays hidden) for the wrong client. A failed status call falls back to
// the loopback-hostname guess rather than degrading the whole session.
async function start() {
  captureInstallPrompt()
  try {
    const version = await api.getLibraryVersion()
    applyClientContext(version.local, version.capability, {
      hasPassword: version.hasPassword,
      dlnaEnabled: version.dlnaEnabled,
      bindLoopback: version.bindLoopback,
    })
  } catch {
    applyClientContext(guessLocalClient())
  }
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  )
}

void start()

// Pinyin search data is ~317 KB and only needed once the user actually types a
// Chinese query, so it lives in its own async chunk. Warming it after the first
// render keeps it off the first-screen critical path.
void import('./lib/pinyin').then(module => module.warmPinyin())

// App-shell service worker, production only — in dev it would fight vite's
// HMR. Registration must never break the app, hence the silent catch.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}