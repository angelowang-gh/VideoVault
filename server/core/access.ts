import express from 'express'
import net from 'net'
import os from 'os'
// Imported rather than global: the VM test sandbox does not provide URL.
import { URL } from 'url'
import { TRUST_PROXY } from './server-config'

// True when the peer address belongs to one of this machine's own network
// interfaces. A host that browses its own LAN URL (http://192.168.1.20:3001)
// is still the host: the connection originates from this machine, not from
// another device. Without this check the request counted as remote, and since
// the server hands the same verdict to the client, both sides agreed that the
// host was a LAN visitor and every host-only control disappeared.
function isOwnInterfaceAddress(address: string): boolean {
  let candidate = address
  // A link-local IPv6 peer may carry a zone (`fe80::1%eth0`); the zone is not
  // part of the address.
  const zone = candidate.indexOf('%')
  if (zone !== -1) candidate = candidate.slice(0, zone)
  if (candidate.startsWith('::ffff:')) candidate = candidate.slice(7)
  if (net.isIP(candidate) === 0) return false
  try {
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const entry of addresses ?? []) {
        if (entry && entry.address === candidate) return true
      }
    }
  } catch { /* a machine without interfaces still has loopback */ }
  return false
}

function isLoopbackAddress(address: string): boolean {
  return address === '::1'
    || /^(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address)
}

function isLocalControlRequest(req: express.Request): boolean {
  // req.ip honors X-Forwarded-For only when the deployment opted in via
  // VIDEOVAULT_TRUST_PROXY (see server-config); the default reads the socket
  // address and ignores forwarded headers outright, so a LAN device cannot
  // masquerade as 127.0.0.1 with a header.
  const socketAddress = req.socket.remoteAddress || ''
  let address = TRUST_PROXY ? (req.ip || '') : socketAddress
  // The dev setup fronts the API with the Vite proxy (`npm run dev`). When
  // that proxy is exposed with `vite --host`, every LAN device's request
  // arrives from the proxy's own loopback connection — without this branch
  // the proxy address alone would hand every LAN visitor the host's
  // local-only powers (filesystem browsing, scan-path edits, deletes,
  // password changes). Our vite.config sets `xfwd`, so the proxy appends the
  // real client address to X-Forwarded-For: only when the peer is loopback
  // AND a forwarded header is present (and TRUST_PROXY is off, so this is
  // not a declared reverse-proxy deployment), the LAST entry — the address
  // our own hop appended, which the client cannot choose — is judged like a
  // direct peer. A LAN device then loses the local-only gates and falls back
  // to the password flow; the host's own browser behind the same proxy still
  // reads as loopback. A direct client cannot exploit the header: its socket
  // is not loopback, so the header is ignored exactly as before.
  if (!TRUST_PROXY && isLoopbackAddress(socketAddress)) {
    const forwarded = req.get('X-Forwarded-For')
    if (forwarded) {
      const last = forwarded.split(',').map(part => part.trim()).filter(Boolean).pop()
      if (last && net.isIP(last) !== 0) address = last
    }
  }
  const loopback = isLoopbackAddress(address)
  if (!loopback && !isOwnInterfaceAddress(address)) return false
  const origin = req.get('Origin')
  if (origin === undefined) return true
  try {
    const url = new URL(origin)
    // Being the host is not enough on its own: a foreign page running in a
    // browser on the host could otherwise drive these routes. The origin must
    // be one of this deployment's own names/addresses — the same set the host
    // gate trusts — so `http://192.168.1.20:3001` is accepted while
    // `http://evil.example` is not.
    return ['http:', 'https:'].includes(url.protocol)
      && hostAllowed(url.hostname)
      && url.origin === origin
  } catch {
    return false
  }
}

// Operator opt-in extras: VIDEOVAULT_ALLOWED_HOSTS is a comma-separated list
// of additional Host names this deployment answers as — exact names
// (media-box.example.net) or `*.suffix` wildcards covering every subdomain
// (*.media.internal). Everything outside this list plus the machine's own
// identity is still refused: an attacker cannot widen the set through the
// environment of the machine they are attacking.
//
// A wildcard over a public wildcard-DNS service (nip.io and friends) is
// different in kind: there, ANYONE controls a subdomain that resolves to ANY
// address — `<lan-ip>.nip.io` needs no rebinding at all — so allowing one
// switches the host gate off for the whole internet. They stay configurable
// (an operator may genuinely rely on one inside a firewalled LAN), but the
// startup log names the risk instead of silently weakening the gate.
const PUBLIC_WILDCARD_DNS_SUFFIXES = new Set([
  'nip.io', 'sslip.io', 'xip.io', 'traefik.me', 'localtest.me', 'lvh.me',
])
const envAllowedHosts: Array<{ exact?: string; wildcardSuffix?: string }> = (() => {
  const raw = process.env.VIDEOVAULT_ALLOWED_HOSTS ?? ''
  const entries: Array<{ exact?: string; wildcardSuffix?: string }> = []
  for (const part of raw.split(',')) {
    const entry = part.trim().toLowerCase()
    if (!entry) continue
    if (entry.startsWith('*.')) {
      const wildcardSuffix = entry.slice(1) // keeps the leading dot
      if (wildcardSuffix.length > 1) {
        entries.push({ wildcardSuffix })
        if (PUBLIC_WILDCARD_DNS_SUFFIXES.has(wildcardSuffix.slice(1))) {
          console.error(`[config] VIDEOVAULT_ALLOWED_HOSTS allows *${wildcardSuffix} — a public wildcard-DNS service. `
            + 'Anyone can register a subdomain of it that resolves to any address, which defeats the DNS-rebinding '
            + 'host gate. Keep this only for a trusted LAN and prefer exact host names otherwise.')
        }
      }
    } else {
      entries.push({ exact: entry })
    }
  }
  return entries
})()

function hostMatchesExtraEntry(name: string): boolean {
  return envAllowedHosts.some(entry => entry.exact
    ? name === entry.exact
    : name === entry.wildcardSuffix!.slice(1) || name.endsWith(entry.wildcardSuffix!))
}

// The names and addresses this deployment can legitimately be reached by: the
// loopback aliases, the machine's hostname, every current interface address,
// plus the operator's VIDEOVAULT_ALLOWED_HOSTS opt-ins. The set is recomputed
// per call — os.networkInterfaces() costs microseconds, and a laptop that
// changes Wi-Fi, renews DHCP or starts a VPN must not 403 until the process
// restarts. The rebinding defense is indifferent to the cadence: the set is
// derived exclusively from the machine's own identity, never from a name the
// attacker controls. The port is deliberately ignored — the identity that
// matters is the name (a dev server, a test harness on an ephemeral port and
// a proxy on :80 all target the same machine).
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
  for (const entry of envAllowedHosts) add(entry.exact ?? `*${entry.wildcardSuffix}`)
  return hosts
}

function hostAllowed(host: string | undefined): boolean {
  if (!host) return false
  // The Host header carries the port; the whitelist is deliberately port-blind.
  let name = host.toLowerCase()
  if (name.startsWith('[')) {
    const end = name.indexOf(']')
    if (end !== -1) name = name.slice(0, end + 1)
  } else {
    const colon = name.lastIndexOf(':')
    // One colon separates name and port; several mean a bare IPv6 address.
    if (colon !== -1 && name.indexOf(':') === colon) name = name.slice(0, colon)
  }
  return hostMatchesExtraEntry(name) || computeAllowedHosts().has(name)
}

// The current answer to "which Host names does this server accept" — the
// settings section renders this list, wildcard pseudo-entries included.
function allowedHostsSummary(): string[] {
  return [...computeAllowedHosts()].sort()
}

// The subset that can be turned into a working URL: `*.suffix` is a real
// policy but not a real hostname, and a link like http://*.suffix:3001 is
// nonsense. The host-block error page renders only these; the full list
// stays available to the settings endpoint.
function linkableAllowedHosts(): string[] {
  return allowedHostsSummary().filter(host => !host.includes('*'))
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
// A request with no Origin header is only trusted as a write when it carries
// the client header every VideoVault frontend sends. Browsers always send
// Origin on cross-origin fetch/form POSTs, so a foreign page cannot satisfy
// this by omission; what the header does change is that curl/Python/any LAN
// script must opt in explicitly instead of being treated exactly like the SPA.
// Origin can constrain browsers, never local processes, which is why the
// no-password deployment is additionally pinned to loopback by core/exposure
// unless this network was explicitly trusted.
const CLIENT_HEADER = 'X-VideoVault-Client'

function isTrustedWriteRequest(req: express.Request): boolean {
  if (isLocalControlRequest(req)) return true
  // Re-checking the Host here keeps each route's verdict self-contained even
  // if the global gate is ever bypassed by a direct router mount.
  if (!hostAllowed(req.get('Host'))) return false
  const origin = req.get('Origin')
  if (origin === undefined) return req.get(CLIENT_HEADER) === '1'
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && url.host === req.get('Host')
      && url.origin === origin
  } catch {
    return false
  }
}

// Key for the per-client rate limiters.
//
// Behind a proxy that was explicitly declared via VIDEOVAULT_TRUST_PROXY, the
// address comes from req.ip: Express resolves it against the declared hop
// count (VIDEOVAULT_TRUST_PROXY_HOPS), walking back exactly that many trusted
// hops from the socket. With one proxy that is the last X-Forwarded-For entry;
// with two in front of the app it is the second-to-last — the entry our own
// edge appended. Reading the last entry unconditionally put every household
// device behind that second proxy into one bucket, because the last entry was
// the proxy they share. It is also the same address isLocalControlRequest
// judges, so the limiter and the access decision can no longer disagree about
// who the client is. Only a literal IP is accepted, in its plain form; a
// non-literal peer (a Unix socket) falls back to the socket address instead of
// to a value a client could choose.
//
// Without that opt-in the socket address is the only trustworthy peer, and a
// direct loopback script cannot escape its bucket by sending a header — which
// is exactly the bypass the old unconditional XFF read allowed. The header is
// never used for access decisions, only for bucketing.
export function clientKey(req: express.Request): string {
  const socketAddress = req.socket.remoteAddress || ''
  if (TRUST_PROXY) {
    const ip = normalizeIp(req.ip)
    if (ip) return ip
    return normalizeIp(socketAddress) || socketAddress || 'local'
  }
  // Same unwinding as isLocalControlRequest for the dev Vite proxy: a
  // loopback peer carrying X-Forwarded-For buckets by the address our own
  // hop appended, so LAN visitors behind `vite --host` do not all share one
  // rate-limit bucket. A non-loopback peer keeps the socket address — its
  // header is never believed.
  if (isLoopbackAddress(socketAddress)) {
    const forwarded = req.get('X-Forwarded-For')
    if (forwarded) {
      const last = forwarded.split(',').map(part => part.trim()).filter(Boolean).pop()
      // Express may present IPv4 peers as ::ffff:a.b.c.d; both forms are valid.
      if (last && net.isIP(last) !== 0) return last
    }
  }
  return socketAddress || 'local'
}

// A bare IP literal in its plain form, or null for anything else. Express
// reports an IPv4 socket peer as ::ffff:a.b.c.d; the two spellings must land
// in the same bucket as the plain form a proxy would write into a header.
function normalizeIp(value: string | undefined): string | null {
  if (!value) return null
  const bare = value.replace(/^::ffff:/, '')
  return net.isIP(bare) !== 0 ? bare : null
}

export { isLocalControlRequest, isTrustedWriteRequest, hostAllowed, allowedHostsSummary, linkableAllowedHosts }
