import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/error-boundary'
import './index.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
)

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