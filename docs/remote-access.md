# Remote access (optional)

VideoVault is designed for the home and the LAN: it listens on `127.0.0.1` by default and opens to the LAN only after an access password is set or the network is explicitly trusted.
This page gives two routes to reach it from elsewhere **without exposing the service to the public internet**: a Tailscale private network, or a TLS reverse proxy.
Both require an access password first; the manager password is what separates "edit the library" from "watch only".

> What is deliberately not done: no direct public exposure or port forwarding, no built-in account system, no automatic TLS. Do not forward port 3001 to the internet.

This is the English edition of [远程访问方案.md](远程访问方案.md). The two are meant to stay in sync: a change here belongs in both.

---

## Route A: Tailscale (recommended, no port forwarding)

Tailscale puts your devices on one private network, so the home server and your phone or laptop reach each other while port 3001 stays invisible from the internet.

### A1. Direct access (fastest, HTTP)

1. Install Tailscale on the server and on the phone, and sign both into the same tailnet.
2. Start VideoVault on the server as usual (`npm start`, systemd or compose all work).
3. Set an access password in the app (Settings → Access Password); without one the service stays on loopback and Tailscale cannot reach it either.
4. On the phone, open `http://<server's Tailscale IP>:3001` (a `100.x.y.z` address; `tailscale ip -4` prints it).

A Tailscale `100.x` address is one of the server's own interface addresses, so it is already on the Host allowlist and direct access needs no extra variable.
To use a MagicDNS name instead (such as `http://media-box.tailnet-xxxx.ts.net:3001`), that name has to go on the allowlist:

```bash
VIDEOVAULT_ALLOWED_HOSTS=media-box.tailnet-xxxx.ts.net
```

The Tailscale link itself is encrypted by WireGuard and never crosses the internet in clear, but browser to app is still HTTP — an insecure context —
so on this route **the PWA cannot be installed and offline copies do not work** (a service worker needs HTTPS or localhost). Use A2 for those.

### A2. `tailscale serve` (HTTPS; friendlier to a locked screen and to installing the PWA)

`tailscale serve` terminates TLS on the machine and forwards the requests to `127.0.0.1:3001`:

```bash
tailscale serve --bg 3001
tailscale serve status   # note the https://<host>.<tailnet>.ts.net address
```

On older Tailscale versions without the `--bg` form, use `tailscale serve https / http://127.0.0.1:3001`.
Only under HTTPS can the PWA be installed, and the service worker and offline copies be used.

The catch: serve's requests arrive from **the machine's own loopback**. Without declaring the proxy, the app takes every tailnet user for "the host machine"
and opens the host-only operations — scan paths, delete, backup restore. Set all three:

```bash
VIDEOVAULT_PASSWORD='your access password'
VIDEOVAULT_TRUST_PROXY=1
VIDEOVAULT_ALLOWED_HOSTS=media-box.tailnet-xxxx.ts.net
```

- `VIDEOVAULT_TRUST_PROXY=1` makes the app trust the `X-Forwarded-For` that `tailscale serve` writes, so "is this the host" is decided by the real tailnet client.
- `VIDEOVAULT_ALLOWED_HOSTS` takes the `*.ts.net` name serve actually uses (never `*`).
- **Do not use `tailscale funnel`**: Funnel publishes the service to the public internet, which contradicts this project's security boundary.

To verify: on the phone, open Settings → Access Password and confirm the security status card does not read "host"; host-only buttons such as deleting or remapping a scan path should be unavailable. If the phone can still perform host operations, the proxy headers are not being recognised — check the three variables above.

---

## Route B: Caddy / Nginx reverse proxy + TLS

For a home that already has internal names (an internal DNS domain, `*.home.arpa`), or a VPS with a WireGuard/Tailscale tunnel.
The repository ships two templates:

- [deploy/compose.remote.yml](../deploy/compose.remote.yml): VideoVault and Caddy as two containers, the app port bound to `127.0.0.1` only.
- [deploy/Caddyfile](../deploy/Caddyfile): the Caddy reverse-proxy configuration.

```bash
# from the repository root; substitute your domain
VIDEOVAULT_PUBLIC_HOST=media.example.net docker compose -f deploy/compose.remote.yml up -d --build
```

The app side must set these (the template already does):

| Variable | Value | Why |
| --- | --- | --- |
| `VIDEOVAULT_PASSWORD` | your access password | without one, anyone who can connect can read and write |
| `VIDEOVAULT_TRUST_PROXY` | `1` | trust the proxy's `X-Forwarded-For`; otherwise every remote client looks like the host |
| `VIDEOVAULT_ALLOWED_HOSTS` | `media.example.net` | the proxy preserves the original Host, so the Host allowlist must know it |
| `VIDEOVAULT_TRUST_PROXY_HOPS` | `1` (default) | one proxy layer; raise it with the hop count for more (1–10). Both the host decision and the rate-limit buckets — login throttling among them — key on the address this resolves |

Three hard requirements on the proxy side:

1. **Preserve the original Host** (Caddy does by default; Nginx with `proxy_set_header Host $host;`). Do not rewrite it to `localhost`:
   the browser's `Origin` would then disagree with the Host, and every write would answer 403.
2. **Write the real client address**: Caddy appends `X-Forwarded-For` by default; Nginx with
   `proxy_set_header X-Forwarded-For $remote_addr;` (overriding is the safest; `$proxy_add_x_forwarded_for` is secure too, but every extra proxy layer means raising the hop count).
   The hop count must equal the real number of proxy layers. With two proxies (a CDN or edge, then an inner Nginx, then the app) and the count still at 1, the last
   `X-Forwarded-For` entry is the proxy everyone passes through, so all devices share one login rate-limit bucket — one device mistyping its password locks the whole family out for 15 minutes.
3. **TLS must actually work**: public domain names use ACME; a purely internal name can use `tls internal`, but phones and computers then need Caddy's root certificate installed,
   or the browser blocks the page. For a home, the simplest HTTPS is still `tailscale serve` in route A2.

The equivalent Nginx snippet:

```nginx
location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;          # let Range / streaming playback pass straight through
    proxy_read_timeout 3600s;     # long videos, transcodes
}
```

---

## Security checklist (all required)

- [ ] Set an **access password**; add the manager password only when "watch only" and "manage" need telling apart.
- [ ] `VIDEOVAULT_ALLOWED_HOSTS` lists only the domain or host names actually in use — never `*`, and never public wildcard-DNS names such as `*.nip.io`.
- [ ] A proxy deployment sets `VIDEOVAULT_TRUST_PROXY=1`, and the proxy is confirmed to write `X-Forwarded-For`.
- [ ] Keep DLNA off (the app turns it off by itself while a password is set), and do not expose the DLNA port beyond the tailnet.
- [ ] No `tailscale funnel`, and no port forwarding for 3001 on the router.
- [ ] Give share links a short lifetime as needed, and revoke them in the player's share dialog when done; revoking takes effect at once.
- [ ] HTTPS whenever a public domain sits behind the proxy; the login cookie then carries `Secure` automatically.
- [ ] Export or encrypt the database backup regularly (Settings → Database backups); `data/models/` does not travel with a backup and must be kept separately.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| The page says the Host is not allowed (403) | The name you used is not on the allowlist: add it to `VIDEOVAULT_ALLOWED_HOSTS` and restart |
| A remote client can see host buttons such as scan paths, delete or backup | The proxy is not being recognised: set `VIDEOVAULT_TRUST_PROXY=1`, confirm the proxy writes `X-Forwarded-For`, and that the request is not arriving over a direct loopback connection |
| The page opens, but saving a tag or rating answers 403 | The proxy rewrote the Host or dropped the Origin: preserve the original Host as above, and put that domain on the allowlist |
| The phone keeps asking for the password | The access password is in force; this is expected — sign in once (the cookie lasts 30 days) |
| A video downloads but does not play | The browser does not support the container or codec: play it online once so a remux copy is generated, or use the HLS transcode; share links prefer an existing remux copy |
| An HTTPS certificate warning | You are on `tls internal` with its self-signed root: install Caddy's root certificate, or switch to `tailscale serve` or public ACME |
