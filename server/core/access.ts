import express from 'express'
import os from 'os'
// Imported rather than global: the VM test sandbox does not provide URL.
import { URL } from 'url'
import { TRUST_PROXY } from './server-config'

function isLocalControlRequest(req: express.Request): boolean {
  // req.ip honors X-Forwarded-For only when the deployment opted in via
  // VIDEOVAULT_TRUST_PROXY (see server-config); the default reads the socket
  // address and ignores forwarded headers outright, so a LAN device cannot
  // masquerade as 127.0.0.1 with a header. A same-machine reverse proxy
  // therefore presents its own loopback address and every local-only gate
  // opens for its clients — a proxy deployment must authenticate its clients
  // itself, or bind the server away from the proxy's reach.
  const address = TRUST_PROXY ? (req.ip || '') : (req.socket.remoteAddress || '')
  if (address !== '::1' && !/^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)) return false
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && url.origin === origin
  } catch {
    return false
  }
}

// The names and addresses this deployment can legitimately be reached by: the
// loopback aliases, every address of every local interface, and the machine's
// hostname. The port is deliberately ignored — the identity that matters is
// the name, which a rebinding attacker does not control. A request whose Host
// is not on the list either comes from a browser that resolved an
// attacker-chosen domain at this machine's IP (DNS rebinding) or from a proxy
// that forwarded without rewriting Host; both are refused before any handler
// runs.
let allowedHosts: Set<string> | null = null

function computeAllowedHosts(): Set<string> {
  const hosts = new Set<string>()
  const add = (host: string) => { hosts.add(host.toLowerCase()) }
  add('localhost')
  add('127.0.0.1')
  add('[::1]')
  try { add(os.hostname()) } catch { /* a machine without a hostname still has its addresses */ }
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (!address) continue
      add(address.address.includes(':') ? `[${address.address}]` : address.address)
    }
  }
  return hosts
}

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false
  if (!allowedHosts) allowedHosts = computeAllowedHosts()
  // The Host header carries the port; the whitelist is deliberately port-blind
  // (a dev server, a test harness on an ephemeral port and a proxy on :80 all
  // target the same machine).
  let name = host.toLowerCase()
  if (name.startsWith('[')) {
    const end = name.indexOf(']')
    if (end !== -1) name = name.slice(0, end + 1)
  } else {
    const colon = name.lastIndexOf(':')
    // One colon separates name and port; several mean a bare IPv6 address.
    if (colon !== -1 && name.indexOf(':') === colon) name = name.slice(0, colon)
  }
  return allowedHosts.has(name)
}

// Metadata writes are also trusted from same-origin LAN clients: the SPA
// served by this very server (a phone at http://192.168.x.x:3001) either sends
// no Origin header (same-origin PUT) or one whose host matches the request's
// Host — and every trusted host is on the whitelist below, so an
// attacker-chosen hostname can never pass either leg. A foreign page driving a
// visitor's browser cross-origin carries a mismatching Origin and is rejected;
// the host gate closes the DNS rebinding route on top.
// Process-launching and file-touching routes keep the strict local rule.
//
// A request with no Origin header is trusted as a write, subject to the same
// Host whitelist. Browsers always send Origin on cross-origin fetch/form
// POSTs, so this does not open a CSRF hole; what it does mean is that
// curl/Python/any LAN script is treated exactly like the SPA when no access
// password is set. That is deliberate — Origin can constrain browsers, never
// local processes — but it is the reason a password-less deployment must stay
// off the public internet. See README "本地使用" for the same statement in
// user-facing terms.
function isTrustedWriteRequest(req: express.Request): boolean {
  if (isLocalControlRequest(req)) return true
  // Re-checking the Host here keeps each route's verdict self-contained even
  // if the global gate is ever bypassed by a direct router mount.
  if (!hostAllowed(req.get('Host'))) return false
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && url.host === req.get('Host')
      && url.origin === origin
  } catch {
    return false
  }
}

export { isLocalControlRequest, isTrustedWriteRequest, hostAllowed }
