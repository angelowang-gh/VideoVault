import express from 'express'
import { app } from '../app'
import { isLocalControlRequest, allowedHostsSummary } from '../core/access'
import { stopDlna } from './dlna'
import {
  hasPassword, verifyPassword, setPassword,
  hasManagerPassword, verifyManagerPassword, setManagerPassword,
  createSession, sessionCookieHeader, clearSessionCookieHeader,
  requestAuthenticated, destroyRequestSession, sanitizeNext,
  loginRateLimited, noteLoginFailure, noteLoginSuccess,
} from '../core/auth'
import { clientKey } from '../core/access'
import { BIND_LOOPBACK } from '../core/server-config'
import { isLanTrusted, envTrustsLan, setLanTrusted, shouldBindLoopback, applyLanBinding } from '../core/exposure'
import { logInfo, logWarn } from '../core/logger'

// --- /auth: the password gate's own surface ---
// Reachable without a session by design (the gate exempts the prefix). The
// login page is a self-contained HTML document — no build step, no asset
// requests — because it must render before the SPA (and its API calls) can.
// Password management itself stays a local-control route: LAN clients may
// verify the password, never change it.

const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VideoVault — Sign in</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #101014; color: #e7e7ea; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
  .card { width: min(360px, calc(100vw - 32px)); padding: 32px 28px; border-radius: 14px;
          background: #1a1a20; border: 1px solid #2c2c34; }
  h1 { font-size: 18px; font-weight: 600; letter-spacing: .02em; }
  p.hint { margin: 8px 0 20px; font-size: 12.5px; color: #9a9aa5; line-height: 1.5; }
  label { display: block; font-size: 12px; color: #9a9aa5; margin-bottom: 6px; }
  input[type=password] { width: 100%; height: 40px; padding: 0 12px; border-radius: 8px;
         border: 1px solid #2c2c34; background: #101014; color: #e7e7ea; font-size: 14px; outline: none; }
  input[type=password]:focus { border-color: #6c8cff; }
  button { width: 100%; height: 40px; margin-top: 14px; border: none; border-radius: 8px;
           background: #6c8cff; color: #0d0d12; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .55; cursor: default; }
  .error { min-height: 18px; margin-top: 12px; font-size: 12.5px; color: #ff7a7a; }
</style>
</head>
<body>
<div class="card">
  <h1>VideoVault</h1>
  <p class="hint">This library is protected by an access password. The host machine is always trusted.</p>
  <form id="form">
    <label for="password">Access password</label>
    <input id="password" type="password" autocomplete="current-password" autofocus>
    <button type="submit" id="go">Sign in</button>
    <div class="error" id="error" role="alert"></div>
  </form>
</div>
<script>
  var params = new URLSearchParams(location.search)
  var asked = params.get('next') || '/'
  var next = '/'
  // The same rule the server applies to its own redirects: the target starts
  // with a single slash and, once parsed, still points at this origin — and
  // so does the path that comes back out of the parser. A browser treats a
  // backslash as a slash in an http URL, so looking at the first characters
  // alone let another host through; and "/..//host" parses to the path
  // "//host", which names that host again.
  try {
    var target = new URL(asked, location.origin)
    if (asked.charAt(0) === '/' && target.origin === location.origin) next = target.pathname + target.search + target.hash
    if (next.indexOf('//') === 0) next = '/'
  } catch (error) {}
  var busy = false
  document.getElementById('form').addEventListener('submit', function (event) {
    event.preventDefault()
    if (busy) return
    busy = true
    var button = document.getElementById('go')
    var error = document.getElementById('error')
    button.disabled = true
    error.textContent = ''
    fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('password').value }),
    }).then(function (res) {
      if (res.ok) { location.replace(next); return null }
      return res.json().catch(function () { return {} })
    }).then(function (body) {
      if (!body) return
      error.textContent = (body && body.error) || 'Sign in failed'
      button.disabled = false
      busy = false
      document.getElementById('password').select()
    }).catch(function () {
      error.textContent = 'Sign in failed'
      button.disabled = false
      busy = false
    })
  })
</script>
</body>
</html>`

app.get('/auth', (req, res) => {
  if (hasPassword() && requestAuthenticated(req)) {
    res.redirect(302, sanitizeNext(req.query.next) ?? '/')
    return
  }
  res.type('html').send(LOGIN_PAGE)
})

app.post('/auth/login', express.json({ limit: '8kb' }), (req, res) => {
  if (!hasPassword()) {
    res.json({ success: true, data: { next: '/' } })
    return
  }
  if (loginRateLimited(req, res)) return
  const password = (req.body ?? {}).password
  if (typeof password !== 'string') {
    res.status(401).json({ success: false, error: 'Wrong password' })
    return
  }
  // One login field, two secrets: the manager password (when configured)
  // creates a manager session, the access password a viewer session. Every
  // failed attempt counts against the same throttle regardless of which
  // secret it aimed at.
  const role = verifyManagerPassword(password) ? 'manager'
    : !hasManagerPassword() && verifyPassword(password) ? 'manager'
    : verifyPassword(password) ? 'viewer'
    : null
  if (role === null) {
    noteLoginFailure(req)
    // Audit trail: the file logger is the only durable record of who tried to
    // get in (the in-memory throttle map resets on restart).
    logWarn(`[auth] failed login from ${clientKey(req)}`)
    res.status(401).json({ success: false, error: 'Wrong password' })
    return
  }
  noteLoginSuccess(req)
  logInfo(`[auth] login ok from ${clientKey(req)} as ${role}`)
  sessionCookieHeader(req, res, createSession(role))
  res.json({ success: true, data: { next: sanitizeNext((req.body ?? {}).next) ?? '/' } })
})

app.post('/auth/logout', (req, res) => {
  destroyRequestSession(req)
  clearSessionCookieHeader(req, res)
  res.json({ success: true, data: {} })
})

// Which Host names this deployment answers as — backing data for the
// settings panel's "allowed hosts" display (the host-block error page links
// the same list). Host-only: the list enumerates this machine's own
// addresses, which a LAN client has no business reading.
app.get('/api/access/allowed-hosts', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Allowed hosts are only available to local clients' })
    return
  }
  res.json({ success: true, data: { hosts: allowedHostsSummary() } })
})

// Public status: the settings panel reads it to render the password section.
app.get('/auth/status', (req, res) => {
  res.json({
    success: true,
    data: {
      enabled: hasPassword(),
      authenticated: requestAuthenticated(req) || !hasPassword(),
      managerPasswordEnabled: hasManagerPassword(),
      // Exposure posture: the settings panel shows whether other devices can
      // reach this install and offers the explicit opt-in when they cannot.
      lanTrusted: isLanTrusted(),
      // Whether the trust comes from VIDEOVAULT_TRUST_LAN: the settings panel
      // cannot revoke that, so it explains instead of offering the button.
      lanTrustedByEnv: envTrustsLan(),
      bindLoopback: shouldBindLoopback(hasPassword()),
    },
  })
})

// The manager password decides which LAN sign-ins may organize the library.
// Like the access password itself, this is a host-machine control: a LAN
// client can never see, set or clear it.
app.post('/auth/manager-password', express.json({ limit: '8kb' }), (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Password settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const password = (req.body ?? {}).password
  if (password !== null && (typeof password !== 'string' || (password.length > 0 && password.length < 4) || password.length > 256)) {
    res.status(400).json({ success: false, error: 'password must be a string of 4-256 characters (empty string or null removes the manager password)' })
    return
  }
  const wasEnabled = hasManagerPassword()
  setManagerPassword(typeof password === 'string' && password.length > 0 ? password : null)
  res.json({
    success: true,
    data: {
      managerPasswordEnabled: hasManagerPassword(),
      message: !hasManagerPassword()
        ? 'Manager password removed — every sign-in gets full library editing again'
        : wasEnabled ? 'Manager password changed — all devices must sign in again'
        : 'Manager password enabled — access-password sign-ins are read-only now',
    },
  })
})

// Changing the password is a host-machine control, like scan paths and file
// deletion: the gate never even asks a LAN client for it.
app.post('/auth/password', express.json({ limit: '8kb' }), (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'Password settings are only available to local clients' })
    return
  }
  if (!req.is('application/json')) {
    res.status(415).json({ success: false, error: 'A JSON request is required' })
    return
  }
  const password = (req.body ?? {}).password
  if (typeof password !== 'string' || (password.length > 0 && password.length < 4) || password.length > 256) {
    res.status(400).json({ success: false, error: 'password must be a string of 4-256 characters (empty string removes the password)' })
    return
  }
  const wasEnabled = hasPassword()
  setPassword(password)
  // SSDP has no authentication: the moment a password goes on, discovery must
  // stop announcing a server nobody can browse any more (the byebye also
  // removes it from renderers that already listed it). Startup refuses to
  // announce while a password is set; this closes the reverse order.
  if (hasPassword()) stopDlna()
  // Setting a password is one of the two legal ways to open the LAN, so move
  // the listener now. Removing the password again tightens it back to loopback
  // unless this network was explicitly trusted.
  applyLanBinding(hasPassword())
  const lanOpen = !shouldBindLoopback(hasPassword())
  res.json({
    success: true,
    data: { enabled: hasPassword(), bindLoopback: !lanOpen, message: hasPassword()
      ? (wasEnabled ? 'Access password changed — all devices must sign in again'
        : 'Access password enabled — LAN access is on, DLNA discovery stopped')
      : (lanOpen
        ? 'Access password removed — this network is trusted, so LAN devices stay connected'
        : 'Access password removed — the server is back to this machine only; trust the network to allow LAN devices') },
  })
})

// Explicit opt-in to the old behaviour: no password, but every device on this
// network may read and edit the library. Host-only, persisted, and applied to
// the running listener immediately so the user does not have to restart.
app.post('/auth/trust-lan', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'LAN trust can only be changed from the host machine' })
    return
  }
  if (envTrustsLan()) {
    res.json({
      success: true,
      data: {
        lanTrusted: true,
        bindLoopback: shouldBindLoopback(hasPassword()),
        message: 'LAN access is already enabled by VIDEOVAULT_TRUST_LAN',
      },
    })
    return
  }
  setLanTrusted(true)
  logInfo(`[security] LAN trust enabled from the host (${clientKey(req)})`)
  const pinned = shouldBindLoopback(hasPassword())
  res.json({
    success: true,
    data: {
      lanTrusted: true,
      bindLoopback: pinned,
      message: pinned
        ? 'LAN trust saved, but VIDEOVAULT_BIND=loopback keeps this server on the host machine'
        : 'LAN access enabled — other devices on this network can now open this library',
    },
  })
  // Let the response above leave over the old listener before moving it.
  applyLanBinding(hasPassword())
})

// The reverse decision, so trusting the network is not a one-way door. With
// no password it moves the listener back to 127.0.0.1: every LAN device loses
// the server the moment this response has left, and so does a host browser
// that opened the app through a LAN address (hence the hint in the message).
app.post('/auth/untrust-lan', (req, res) => {
  if (!isLocalControlRequest(req)) {
    res.status(403).json({ success: false, error: 'LAN trust can only be changed from the host machine' })
    return
  }
  if (envTrustsLan()) {
    res.json({
      success: true,
      data: {
        lanTrusted: true,
        bindLoopback: shouldBindLoopback(hasPassword()),
        message: 'LAN access is forced on by VIDEOVAULT_TRUST_LAN — remove the variable and restart to close it',
      },
    })
    return
  }
  const wasTrusted = isLanTrusted()
  setLanTrusted(false)
  if (wasTrusted) logInfo(`[security] LAN trust revoked from the host (${clientKey(req)})`)
  const passwordSet = hasPassword()
  res.json({
    success: true,
    data: {
      lanTrusted: false,
      bindLoopback: shouldBindLoopback(passwordSet),
      message: passwordSet
        ? 'LAN trust revoked — LAN devices still sign in while a password is set; removing the password will return the server to this machine only'
        : BIND_LOOPBACK
          ? 'LAN trust revoked — VIDEOVAULT_BIND=loopback keeps this server on the host machine'
          : 'LAN access revoked — the server is back to this machine only',
    },
  })
  // Same hand-off as the trust route: the answer leaves over the listener
  // that is about to close.
  applyLanBinding(passwordSet)
})
