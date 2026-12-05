# VideoVault

VideoVault is a local-first video library manager that runs in the browser. Point it at folders on your machine or a mounted NAS; it indexes the videos, generates thumbnails and scene chapters, and lets you browse, search, tag, rate and play them — including formats the browser cannot decode on its own.

## Screenshots

| Library | Player |
| --- | --- |
| ![Library](docs/screenshots/library.png) | ![Player](docs/screenshots/player.png) |
| **Cleanup** | **Derived caches** |
| ![Cleanup](docs/screenshots/cleanup.png) | ![Derived caches](docs/screenshots/settings.png) |

## Architecture

A single-node application: the React SPA talks to an Express API on the same origin (in development Vite proxies `/api` and `/video-stream` to `:3001`), and all state lives in one SQLite database.

```text
React 18 + Vite 6 (dist/)  ──HTTP──▶  Express 4 (:3001)
                                          │
                                        data/
                                          videovault.db  SQLite WAL: metadata, tags, watch state…
                                          thumbnails/    auto thumbnails + chosen covers
                                          shots/         chapter screenshots (WebP)
                                          faces/         face crops
                                          remuxed/       browser-friendly MP4 remux cache
                                          hls/           adaptive ladder: master.m3u8 + v0–v3
```

| Layer | Choice |
| --- | --- |
| Frontend | React 18, React Router 7, Vite 6, Tailwind CSS 3 |
| Backend | Express 4 (same origin, no CORS) |
| Media | FFmpeg (`ffmpeg-static`), hardware encoders probed at runtime |
| Faces | insightface buffalo_l through `onnxruntime-node` |
| Storage | SQLite (`better-sqlite3`, WAL) + local image caches |
| Tests | `node --test`, Vitest + Testing Library, Playwright |

## Features

- **Multi-folder scanning** with incremental refresh, move detection (size + filename similarity) and an orphan report for records whose files are gone.
- **Thumbnails and chapters**: FFmpeg thumbnails, instant random preview shots, then background scene-detection chapters (up to 36 per video, 1280 px wide). Each cut is a real chapter; continuous shots keep the random set. Screenshots are stored as WebP (~30% smaller than JPEG); `.jpg` caches from older builds keep serving as-is until regenerated, and selecting one as a cover re-encodes it to JPEG.
- **Playback**: resume positions, watch history and stats, next-episode autoplay for `S01E02`-style series, playlists, shuffle over the whole filtered scope.
- **LAN casting (DLNA / Chromecast)**: a built-in DLNA/UPnP server lets smart TVs browse the library (with Unwatched/Favorites backed by a "TV browses as" profile setting), and containers a TV may not know also get an on-demand MP4 remux `<res>`. Casting to Chromecast sends the HLS master for formats the default receiver may not decode and a direct URL otherwise; a per-video, two-hour token rides the playlists so casting works behind an access password. Known limit: neither TV path writes playback progress back.
- **Unsupported codecs**: on-the-fly HLS transcode with a real ABR ladder — one ffmpeg run encodes up to 1080p/720p/480p into a master playlist with aligned segments, so hls.js switches levels mid-playback (Auto) or pins one without reloading; finished ladders are cached for later plays. The rungs follow the source (tiers that would encode to the same frame collapse to one) and the quality menu lists the heights actually produced. Software encoding (libx264) defaults to a **single** rung — one rung is one realtime encode, which is what a low-power NAS can sustain; the settings page can put 1/2/3 rungs back, trading CPU for adaptive bitrate. When the player opens a file the browser cannot decode, the server starts that same transcode ahead of time, so the viewer joins segments already on disk; the head start never blocks a real playback request and is dropped when nobody watches it. Each finished ladder carries a source fingerprint (size, mtime, encoder, quality, software rung budget, ladder policy), so replacing a file in place or changing transcode settings drops the stale cache and re-transcodes instead of serving the old video. A lossless MP4 remux covers FLV/MKV/AVI containers.
- **Web-copy transcode**: one-click H.264/AAC copy next to the source, with a serial background queue, hardware encoder detection and per-job progress.
- **Online metadata (TMDB, optional)**: with `VIDEOVAULT_TMDB_API_KEY` set, the settings page bulk-matches empty title/year/cast, shows a preview-and-confirm table, fills only empty fields (hand-typed values always win) and downloads posters in two tiers into `data/metadata/<video id>/`. Cards use the local poster and fall back to screenshots offline. Douban is linked, never scraped.
- **Online subtitles (OpenSubtitles, optional)**: with `VIDEOVAULT_OPENSUBTITLES_API_KEY` set, the player's subtitle menu gains an Online section: search by title/year/season/episode in Simplified Chinese, Traditional Chinese, English, Japanese or Korean, pick by release name and download count, and a manager download saves `<video>.<language>.srt` beside the media and selects it. Hidden during offline playback.
- **Offline copies**: "Save offline" on the player downloads in 8 MB chunks (resumable after an interruption, each chunk length-checked) and caches subtitles and chapter times with it. With the network down the player replays the copy through the service worker's Range handler, so seeking reads only the chunks it needs. **Playback is verified in Chrome, Edge and other Chromium browsers**; WebKit/Safari does not route a `<video>` element's requests through the service worker, so the in-app copy is not offered there at all — no "offline" in any label. Those engines get one download control, "Download to device", a plain file for the device's Downloads folder that any player on it can open (and "Cache recent plays" on the History page, which writes the same copies, is off there too). Settings → Offline Content keeps the two apart: "In-app offline copies (Chromium)" manages the cached copies, and "Downloaded to device" holds the notes of downloads started from this browser, with "download again" — the app cannot see the Downloads folder, so it cannot list, play or remove those files. The per-file cap is 4 GB, admission follows the browser's storage estimate.
- **Rule-based tag suggestions**: the Tags page "Suggest" dialog derives tags from probed facts only — 4K/1080p/720p from height, release decades from the year, and Long (≥ 2.5 h) / Short (≤ 10 min). Only videos missing the tag are counted, the preview can be applied wholesale or per tag, and missing tags are created in the same pass. The server recomputes the rules on apply and rejects stale names, so re-running converges. No model inference: fixed, explainable rules.
- **Storage overview**: Settings → Derived caches shows the database (main file plus WAL/SHM), the sum of every derived tier, the data disk's free/total space and how much a cleanup pass could free right now, alongside the per-tier limits with LRU eviction and one-click rebuild of missing thumbnails and shots. Pre-SQLite leftovers (`app-data.json*`, `library-snapshot.json*`, including migration's `.imported-*` copies) are listed separately and can be removed on the host in one click.
- **Cleanup views**: a manager-only Cleanup tab lists finished videos that are still on disk (largest first, one-click recycle with confirmation) and duplicate groups where every copy is rated 1–2★, with a jump to the Duplicates page. Both are rule-based and nothing is deleted without a confirmation.
- **Read-only share links (one video)**: a manager can mint a link for the playing video (1, 7 or 30 days, default 7). `/s/<token>` is a standalone minimal player: whoever holds the link can watch without an account, cannot browse the library and cannot change anything. Only the SHA-256 of the token is stored; the raw link is shown once and can be revoked at any time, and revocation/expiry takes effect immediately. With an access password set, the page and `/api/share/*` stay reachable for the link holder (the token is the credential) while `/api/shares` management stays manager-only. The stream supports Range and is served uncached, preferring an existing browser-friendly remux twin. Links are LAN-only by default; public use needs a reverse proxy and the domain in `VIDEOVAULT_ALLOWED_HOSTS`.
- **Faces**: server-side detection and clustering, manual merge review, filename/subtitle name suggestions. It never infers a real identity from a face.
- **Organisation**: tags, ratings, country/scene/person facets, collections, batch edits, duplicate detection (size groups + full SHA-256) over the current filter.
- **Trash**: files move to the OS recycle bin, and the app keeps a restorable record including tags, rating, progress and playlists.
- **Persistence**: SQLite (WAL) with verified rotating backups, integrity checks, and recovery when a restore is interrupted.
- **Access control**: optional password for network clients; destructive and host-local actions stay disabled off the host machine.

## Usage

1. **Add a folder**: Settings → Video folders; the scan is recursive. On a phone the settings panel has no rail: the bar at the top names the current section and opens a sheet with every section, Advanced included.
2. **Browse**: grid or list, search across filename/description/tags/people/country/scene/device (`Ctrl + K`, pinyin full and initials work for Chinese), with folder/year/tag facets on the left.
3. **Play**: a card opens the player in place; `←`/`→` seek 5 seconds, a click pauses, a double-click toggles fullscreen. Progress saves every 5 seconds and reopening an unfinished video asks to resume. The folder button reveals the file in Explorer (host only).
4. **Watch state**: auto-marked watched at ≥95%, or toggled manually; History lists every play with the position reached.
5. **Batch edits**: multi-select with `Shift`-click ranges, then set tags/rating/country/scene/people in one confirmed pass.
6. **Collections and series**: add to ordered collections from a card, the player or multi-select; `S01E02`-style names group into series with 10-second next-episode autoplay. "Play all" follows the server-side order even when only part of a long collection is loaded.
7. **Cleanup**: the manager-only Cleanup tab lists finished videos still on disk (largest first, recycle with confirmation) and duplicate groups where every copy is rated 1–2★.
8. **Duplicates**: confirmed only by full SHA-256 inside size groups (first/middle/last sampling just decides what gets hashed). Keep one copy, merge the tags/rating/progress of the rest, then recycle them (restorable).
9. **Offline copies**: "Save an offline copy" per device, Chromium only; the copy replays through the service worker with the network down, subtitles and chapters included. Every other browser offers "Download to device" instead.
10. **Household profiles**: the member menu switches profiles for watch state, ratings, favourites and history, in place — the page is not reloaded, so the filter, the scroll position, an open selection and whatever is playing all stay (an open video asks about resuming only if the new member left it mid-way). The host can add members and set a 4–8 digit switch PIN. Profiles are a convenience switch, not accounts (see Notes): members share the library password, and switching only changes whose progress, ratings and favourites this browser records.

## Files: move, rename, delete

Rescans compare the new scan with the stored snapshot. A vanished entry and a new entry are paired only when **the file size matches** and **the name is identical or at least 50% similar by edit distance**; a successful pairing carries tags, rating, country/scene/people, cover, watch state and face records to the new id, and moves the thumbnail/shot caches.

- Different sizes never pair. Unrelated renames (a GoPro `GOPR7381.MP4` → `GX010012.MP4`) stay unmatched and need manual re-filing.
- Ties (several equally good candidates) never migrate; the old record stays.
- A same-folder match wins over a cross-folder one, and cross-folder pairing is only allowed when the target folder is **new** (absent from the snapshot). An existing target folder is refused — the NAS two-way-sync trap where automatic pairing would graft one file's metadata onto another.
- Copies do not migrate (the original never disappears); removing a scan path clears its snapshot rows.
- Migration is not undoable item by item; unmatched vanished entries keep their history.
- Video ids derive from the full path. Deleting a file removes its card on the next refresh; cached thumbnails of videos that left the library are removed by the cache pass, while chosen covers, trash records and offline-scan-path caches are kept.
- Batch move/delete are explicit user actions; nothing else ever modifies or moves the source files.

## Requirements

- Node.js 22 or 24 LTS (22 minimum: `better-sqlite3` 13 requires it; 20 and 18 are not supported).
- Windows is the primary target (Explorer reveal, recycle bin).
- `ffmpeg-static` supplies the FFmpeg binary; hardware encoders are probed at runtime.
- Face models are loaded by `onnxruntime-node` on the server.

## Quick start

```bash
npm install
npm run dev      # Vite on :5173, API on :3001 with a dev proxy
```

Open <http://localhost:5173>.

Quick start (3 minutes):

1. Install Node.js 22+, then run `npm install && npm start` in the project root.
2. Open <http://localhost:3001> and add a media folder under Settings → Video Folders.
3. Click a card once the scan finishes; thumbnails and chapter shots are generated on demand.
4. For other devices, set an access password or click "Trust this network" in Settings first, then open `http://<host-ip>:3001`.

Settings → About shows the version and build commit. `/api/metrics` serves Prometheus text for monitoring (readable on the host machine, by a signed-in client, or by a scraper carrying `VIDEOVAULT_METRICS_TOKEN` — see Deployment → Monitoring). The same panel can **Download diagnostics**: one JSON with the log tail, health, version and library counts, with home/data/media paths replaced by placeholders and credential-like key/value pairs redacted — host-only, made for attaching to a bug report.

Production:

```bash
npm start        # same as: npm run build && tsx server/index.ts
```

Open <http://localhost:3001>. Override the port with `PORT`.

> Do not deploy a copied `dist/` from an older build: `public/sw.js`, the icons and other non-hashed assets are only synced into `dist/` at build time. To reuse an existing build deliberately, run `npx tsx server/index.ts`.

## Deployment

**Docker / NAS**

```bash
VIDEOVAULT_MEDIA_DIR=/volume1/video docker compose up -d --build
```

The multi-stage `Dockerfile` compiles the native dependencies inside the image, so the host needs nothing but Docker. Runtime data is bind-mounted at `./data` (container `/data`), the media directory at `/media` (add it under Settings → Scan paths). The media mount is read-write because trash, "convert to web copy" and subtitle upload all write next to the source. Do not set `VIDEOVAULT_BIND=loopback` inside the container: the published port would answer nothing. The healthcheck polls `/api/health`; override the host port with `VIDEOVAULT_HOST_PORT`.

On a NAS `/media` and `/data` are usually separate filesystems: deleting a video first copies it into `/data/trash` (a cross-device rename is impossible), so leave at least one file's worth of free space on the data volume. Entries stay restorable/permanently deletable from the Trash page. The container runs as root, so new subtitle/trash files are root-owned; add `user: "1000:1000"` (your actual uid:gid) to the compose service and make `/data` writable for it if that matters on your share.

`npm run smoke` is the end-to-end check: it generates a 2-second clip with the bundled FFmpeg, boots a throwaway instance and verifies `/api/health`, the first scan, the thumbnail and the first ranged playback request, printing the local download-to-first-playback time. It exercises the same server code a container or portable package runs.

**systemd**

Install the app under `/opt/videovault`, create the `videovault` user and `/var/lib/videovault`, then use the template [deploy/videovault.service](deploy/videovault.service). It runs `node --import tsx server/index.ts` against the pre-built frontend and reads optional overrides from `/etc/videovault.env` (see [.env.example](.env.example)). The unit ships with `ProtectHome=true`: a library under `/home` is invisible to the service — set it to `false` or keep media in `/srv`, `/mnt`, etc. The media directory must be read-write for the `videovault` user, and the trash directory needs room for one file when it lives on a different filesystem than the media.

**Remote access (optional)**

Do not forward port 3001 on the router. Two supported routes: a **Tailscale private network** (use the `100.x` address directly, or `tailscale serve` for HTTPS on `*.ts.net`) and a **Caddy/Nginx TLS reverse proxy** that preserves the original Host and writes `X-Forwarded-For`. Both require an access password; a reverse proxy or `tailscale serve` also needs `VIDEOVAULT_TRUST_PROXY=1` and `VIDEOVAULT_ALLOWED_HOSTS`, otherwise remote clients are mistaken for the host machine. Full steps, the security checklist and troubleshooting are in [docs/远程访问方案.md](docs/远程访问方案.md) (Chinese), with templates in [deploy/compose.remote.yml](deploy/compose.remote.yml) and [deploy/Caddyfile](deploy/Caddyfile).

**Windows portable package**

Run `npm run package:win` on a Windows host with Node 22+. The output in `release/VideoVault-<version>-win-x64/` bundles `node.exe`, the built frontend, the server and production dependencies. Double-click **Start VideoVault.vbs** to start it without a console window and open the browser once `/api/health` responds; `VideoVault.cmd` does the same with visible output. The package ships `build-info.json` (commit, build time, SHA-256 of every `dist/` file) and the server refuses to start when `dist/` does not match it — replace a frontend by rebuilding the package, never by copying another build's `dist/`. Runtime data stays in `data/` inside the package folder.

To hand a build to someone else, run `npm run release:win`: one command builds, packages and zips `release/VideoVault-v<version>-win-x64.zip`, then writes the matching `.sha256` and `RELEASE-NOTES-<version>.md` taken from that version's `CHANGELOG.md` section. The tag-triggered GitHub workflow performs the same steps; the script covers manual releases on Gitee.

**Monitoring (Prometheus, optional)**

Scrape `http://127.0.0.1:3001/api/metrics` (Prometheus text format). Three callers may read it: the host machine, a signed-in browser session, and a scraper presenting `VIDEOVAULT_METRICS_TOKEN` as a Bearer token. A Prometheus on the same machine needs nothing; one on another machine needs the variable set on the server (16 characters or more) and an `authorization: type: Bearer` block in its scrape config. The token opens that one read-only endpoint and nothing else.

What it exports: liveness and memory, request counts by status class, a **request-latency histogram by route template** `videovault_http_request_duration_seconds` (covering requests under `/api` and `/video-stream`; the labels are `method` and `route` only — a video id in a path never becomes a label; `histogram_quantile` gives the P95), `videovault_videos_total` (the same count as `/api/videos`: videos on an offline disk or in an unreadable subfolder are not included), unreachable scan paths, database writability, the transcode queue and its failures, free space on the data volume, and the backup timestamps (read back from the newest backup file at startup, so a restart does not reset them). The cache byte counts are those of the **last cache census**, and `videovault_cache_census_timestamp_seconds` says when it ran (0 until the first one): a scrape reports the census, it does not start one.

Two templates ship with it: [deploy/prometheus.yml](deploy/prometheus.yml) (the scrape config, with the off-host variant written out) and [deploy/alerts.yml](deploy/alerts.yml) (7 rules: down, database not writable, data volume under 5% free, a scan path unreachable, newest backup older than 48 h, memory growing, API P95 above 2 s; the thresholds are in the expressions — change them to fit the installation).

**Environment variables**

The server does **not** read `.env` automatically; export variables in the shell, use a systemd `EnvironmentFile` or the compose `environment:` block. [.env.example](.env.example) documents everything.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | HTTP port; the Vite dev proxy reads the same value |
| `VIDEOVAULT_DATA_DIR` | `./data` | Runtime data directory (database, thumbnails, HLS cache, logs, models) |
| `VIDEOVAULT_BIND` | policy | `loopback` always binds 127.0.0.1 only |
| `VIDEOVAULT_TRUST_LAN` | off | `1` / `true` explicitly trusts the LAN without a password (containers/services) |
| `VIDEOVAULT_PASSWORD` | unset | Startup access password, overriding the settings panel |
| `VIDEOVAULT_ALLOWED_HOSTS` | empty | Extra allowed Host values, comma separated, `*.example.com` matches subdomains |
| `VIDEOVAULT_TRUST_PROXY` | off | `1` / `true` trusts the proxy's `X-Forwarded-For`; the proxy must preserve the browser's `Host` (rewriting it breaks the Origin write check) and the app password still applies |
| `VIDEOVAULT_TRUST_PROXY_HOPS` | `1` | Trusted proxy hops (1–10), counted from the connecting side |
| `VIDEOVAULT_METRICS_TOKEN` | unset | A random string of 16+ characters; a scraper sending `Authorization: Bearer <token>` can read `/api/metrics` from any machine (that read-only endpoint only) — for a Prometheus on another computer |
| `VIDEOVAULT_SHUTDOWN_DRAIN_MS` | `3500` | Milliseconds to wait for in-flight requests after SIGINT/SIGTERM |
| `VIDEOVAULT_FACE_THREADS` | half the CPU cores | Face inference threads; the settings panel wins |
| `VIDEOVAULT_FFMPEG_BG_THREADS` | half the CPU cores | Decode threads for background transcode/thumbnails |
| `VIDEOVAULT_FACE_PIPELINE` | on | `0` disables automatic face analysis |
| `VIDEOVAULT_META_BACKFILL` | on | `0` disables metadata backfill |
| `VIDEOVAULT_SCENE_UPGRADE` | on | `0` keeps random shots instead of upgrading them to scene chapters |
| `VIDEOVAULT_DUPLICATES_PAUSED` | not paused | `1` starts with on-demand duplicate checks paused |
| `VIDEOVAULT_TMDB_API_KEY` | unset | TMDB API key; enables online matching and poster downloads (feature hidden when empty) |
| `VIDEOVAULT_TMDB_LANGUAGE` | `zh-CN` | TMDB response language (e.g. `en-US`); affects titles and overviews |
| `VIDEOVAULT_BACKUP_KEEP` | `3` | Rotating daily snapshots to keep (1–30; the oldest weekly tier is kept in addition) |
| `VIDEOVAULT_BACKUP_ENCRYPT` | off | `1` writes an encrypted twin next to every automatic snapshot (needs a passphrase) |
| `VIDEOVAULT_BACKUP_PASSPHRASE` | unset | Passphrase for those automatic encrypted twins; the plaintext snapshot stays for unattended restore |
| `VIDEOVAULT_BACKUP_HOOK` | unset | Shell command run after every published snapshot; the snapshot path arrives in `VIDEOVAULT_BACKUP_PATH`, so it can copy the backup, `data/models/` and anything else that is not rebuildable |
| `VIDEOVAULT_BACKUP_HOOK_TIMEOUT_MS` | `300000` | Timeout for that hook; an overrun kills the hook and logs it without failing the finished backup |
| `VIDEOVAULT_OPENSUBTITLES_API_KEY` | unset | OpenSubtitles API key; enables online subtitle search/download in the player (hidden when empty) |
| `VIDEOVAULT_OPENSUBTITLES_USER_AGENT` | `VideoVault` | User-Agent sent to OpenSubtitles (their API requires an identifying one) |
| `HTTPS_PROXY` / `NO_PROXY` | unset | The face model download and the update check honour the standard proxy variables |
| `VIDEOVAULT_UPDATE_CHECK` | on | `0` hides the manual update button in Settings → About (which only calls the Gitee release API when clicked) |


## LAN access

- A fresh install without an access password listens on `127.0.0.1` only — other devices cannot connect. Open the LAN either by setting an access password, or by choosing **Trust this network** in the first-run banner / Settings → Access Password. `VIDEOVAULT_TRUST_LAN=1` pre-sets that trust for containers and service deployments; `VIDEOVAULT_BIND=loopback` always pins the listener.
- With a password, other devices use `http://<host-ip>:3001` and sign in once at `/auth`. Session cookies are `HttpOnly; SameSite=Strict`.
- Writes without an `Origin` header must carry `X-VideoVault-Client: 1` (the SPA sends it automatically; scripts must add it).
- Host-only actions (delete, screenshot generation, transcoding, backup restore, …) answer 403 elsewhere.

## Data

Everything lives under `data/` beside the project: `videovault.db` (SQLite, WAL mode) with its `-wal` and `-shm` companions, `models/` (the ONNX face models), `subtitles/`, the derived caches (`thumbnails/`, `shots/`, `faces/`, `remuxed/`, `hls/`), rotating `.bak-*` database backups with `<name>.manifest.json`, and `job-journal.json` for interrupted background work.

The automatic backup contains only the database plus the cache manifest and job journal. Thumbnails, shots, faces, remuxed files, HLS and subtitles are rebuildable caches; **`models/` is not** — it is a ~191 MB download an offline machine cannot fetch again, so keep a copy of it. To make every backup carry that content automatically, set `VIDEOVAULT_BACKUP_HOOK` (e.g. `rclone copy "$VIDEOVAULT_BACKUP_PATH" remote:videovault/`): it runs asynchronously after the snapshot is published and verified, and a failure is logged without failing the backup.

The Settings → Database backups panel can write an AES-256-GCM copy (`.enc`) of the newest snapshot. The passphrase is used once and never stored, so the file is safe to carry on a USB stick or upload; **Verify latest backup** opens a snapshot read-only and runs `quick_check` without touching the live database, and can also verify an encrypted copy with its passphrase. A `.enc` file placed in the backup directory shows up under **Encrypted copies** and can be restored in place: the server decrypts, runs `quick_check`, backs up the current state, then swaps the database. The same is available without the UI: `VIDEOVAULT_BACKUP_PASSPHRASE=... npm run backup:tool -- encrypt <file>`, `decrypt <file.enc>`, and `drill [name-or-file]` (newest snapshot by default).

For a full disaster recovery, stop the server first (or make sure nothing is writing), then copy the whole `data/` directory. Copying `videovault.db` alone while the server runs is unsafe: committed rows may still live in `-wal`, and the three database files are not an atomic snapshot.

## Development

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:components   # Vitest + Testing Library, with coverage
npm run test:integration
npm run build
npm run test:e2e          # Playwright; build first, runs Chromium + WebKit + four Pixel 7 tests
```

Frontend: React 18, React Router 7, Vite 6, Tailwind CSS 3. Backend: Express 4, better-sqlite3, FFmpeg, onnxruntime-node.

## Notes

**Interface language.** The UI is English-first: source strings, code comments and the settings panel are written in English, and the Chinese dictionary covers a small set of navigation labels. This is a deliberate scope choice for a single-family tool, not a promise of a fully localised interface. The setting says so: it is labelled "Navigation & settings language (Beta)", and the line under it lists what follows the choice — the main tabs, the Settings panel (section names and search box), the Appearance and About sections, and the Undo notice — while the library, the player, the lists and every other message stay in English.

**Single-family network.** VideoVault is not a multi-user product. It has one household password plus an optional manager password, and profiles are a convenience switch without authentication: anyone who can open the app can switch to any profile. That is the intended boundary — it keeps accidental deletions away from family members, while real per-user accounts are left to a future version.

The Chinese [README.md](README.md) carries the same sections; the two are meant to stay in sync, so a feature change belongs in both.
