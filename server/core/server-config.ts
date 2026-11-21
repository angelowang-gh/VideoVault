// Server address policy, kept out of app.ts because the trust boundary in
// core/access.ts needs it too (importing app.ts from there would be circular).

// VIDEOVAULT_BIND=loopback restricts the listener to 127.0.0.1 — the strictest
// stance for a host-only deployment where no other machine may even connect.
// This is no longer the only gate: core/exposure keeps a fresh, password-less
// install on loopback until the user sets a password, trusts the LAN in the
// app, or declares VIDEOVAULT_TRUST_LAN=1. This flag still pins the listener
// regardless of those choices.
export const BIND_LOOPBACK = process.env.VIDEOVAULT_BIND === 'loopback'

// Forwarded headers are zero-trust by default: X-Forwarded-For is trivially
// forgeable by any direct client, so honoring it would let a LAN device
// masquerade as 127.0.0.1 and walk through every local-only gate. Setting
// VIDEOVAULT_TRUST_PROXY=1 declares that this deployment actually sits behind
// a reverse proxy: req.ip starts honoring the hop-counted X-Forwarded-For, so
// proxied remote clients stay distinguishable from local ones and the app's
// own password gate still applies. The proxy must overwrite the header with the
// real peer (not append a client-supplied chain) and must preserve the
// browser's Host — rewriting it breaks the Origin check on every write.
export const TRUST_PROXY = process.env.VIDEOVAULT_TRUST_PROXY === '1'
  || process.env.VIDEOVAULT_TRUST_PROXY === 'true'

// How many proxy hops in front of the app are trusted. "true" (unlimited) is
// what makes a forged header dangerous: Express then takes the LEFTMOST
// X-Forwarded-For entry as req.ip, and the common nginx preset
// ($proxy_add_x_forwarded_for) APPENDS the real peer instead of overwriting —
// so a client that sends "X-Forwarded-For: 127.0.0.1" ends up looking like the
// host machine and walks through every local-only gate (access password
// included). Counting from the right instead means only the entry the proxy
// itself wrote is believed. Operators with a longer chain set
// VIDEOVAULT_TRUST_PROXY_HOPS; anything unparsable falls back to a single hop.
export const TRUST_PROXY_HOPS: number = (() => {
  const raw = process.env.VIDEOVAULT_TRUST_PROXY_HOPS
  const parsed = raw === undefined ? NaN : Number(raw)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 10 ? parsed : 1
})()
