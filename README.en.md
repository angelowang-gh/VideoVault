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
React 19 + Vite 8 (dist/)  ──HTTP──▶  Express 5 (:3001)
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
| Frontend | React 19, React Router 7, Vite 8, Tailwind CSS 4 |
| Backend | Express 5 (same origin, no CORS) |
| Media | FFmpeg (`ffmpeg-static`), hardware encoders probed at runtime |
| Faces | insightface buffalo_l through `onnxruntime-node` |
| Storage | SQLite (`better-sqlite3`, WAL) + local image caches |
| Tests | `node --test`, Vitest + Testing Library, Playwright |

## Features

- **Multi-folder scanning** with incremental refresh, move detection (size + filename similarity) and an orphan report for records whose files are gone.
- **Thumbnails and chapters**: FFmpeg thumbnails, instant random preview shots, then background scene-detection chapters (up to 36 per video, 1280 px wide). Each cut is a real chapter; continuous shots keep the random set. Screenshots are stored as WebP (~30% smaller than JPEG); `.jpg` caches from older builds keep serving as-is until regenerated, and selecting one as a cover re-encodes it to JPEG.
- **Playback**: resume positions, watch history and stats, next-episode autoplay for `S01E02`-style series, playlists, shuffle over the whole filtered scope.
- **LAN casting (DLNA / Chromecast)**: a built-in DLNA/UPnP server lets smart TVs browse the library (with Unwatched/Favorites backed by a "TV browses as" profile setting), and containers a TV may not know also get an on-demand MP4 remux `<res>`. Casting to Chromecast sends the HLS master for formats the default receiver may not decode and a direct URL otherwise; a per-video, two-hour token rides the playlists so casting works behind an access password. Whether progress is written back depends on the path: while casting, the browser that started the cast reads the TV's position every 5 seconds and records it — history, Continue watching and the watched mark — exactly like playback in that browser (a switch in Settings → LAN Sharing (DLNA), on by default, changed on the host); once that tab is closed the TV keeps playing but nothing reports its position. DLNA playback from a TV is never written back: the protocol carries no feedback.
- **Unsupported codecs**: on-the-fly HLS transcode with a real ABR ladder — one ffmpeg run encodes up to 1080p/720p/480p into a master playlist with aligned segments, so hls.js switches levels mid-playback (Auto) or pins one without reloading; finished ladders are cached for later plays. The rungs follow the source (tiers that would encode to the same frame collapse to one) and the quality menu lists the heights actually produced. Software encoding (libx264) defaults to a **single** rung — one rung is one realtime encode, which is what a low-power NAS can sustain; the settings page can put 1/2/3 rungs back, trading CPU for adaptive bitrate. When the player opens a file the browser cannot decode, the server starts that same transcode ahead of time, so the viewer joins segments already on disk; the head start never blocks a real playback request and is dropped when nobody watches it. Each finished ladder carries a source fingerprint (size, mtime, a SHA-256 of the first and last 64 KiB of the file, encoder, quality, software rung budget, ladder policy), so replacing a file in place or changing transcode settings drops the stale cache and re-transcodes instead of serving the old video — even when the replacement keeps the size and the timestamps, as a timestamp-preserving copy or `touch -r` does; only the two ends are sampled, so a change confined to the middle of a file is outside it. Ladders cached before this change are rebuilt once, on their next play. A lossless MP4 remux covers FLV/MKV/AVI containers.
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
- **Trash**: on Windows a deleted file goes to the system Recycle Bin; on macOS and Linux it moves into the app's own `data/trash` (neither system exposes its bin portably, so the file does not appear in the desktop's). Either way the app keeps a restorable record including tags, rating, progress and playlists. A delete takes about two seconds on Windows; the first one issued within seconds of a start can take about six, while the Recycle Bin is still being counted in the background.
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

## Duplicate checks

**On-demand checking and progress**

- A video is queued when its thumbnail actually scrolls into the viewport, and same-size candidates are gathered within the same basic filter — folder, year, search, tags. A video that was previewed once is not missed later for having scrolled out of view again.
- Within one filter and one library snapshot, a video that has already been submitted is not queued twice by repeated previews. Changing the basic filter or refreshing the library may queue it again; while the file is unchanged, a valid hash from the cache is reused (in memory and persisted in the database).
- Equal size only makes a candidate. Large files are sampled at the head, middle and tail first, and a duplicate is confirmed only on an **identical full SHA-256**. Same size, a similar cover or a matching sample proves nothing on its own.
- Beside the tab strip sit the duplicate check's two icon buttons with the handled/queued counts: pause/resume, and **Check all**. Hover for the scope, the state and the number of failures.
- Pausing keeps the progress of the current scope; resuming continues under the current basic filter. **Check all** is manual only and ignores the current filter; while paused it does not start, and nothing unpauses on its own.
- The progress number is not the size of the library. The handled count includes failed checks, and failures are shown separately; a finished queue means neither that every video was checked nor that every check succeeded.
- Hashes are persisted in the database's `duplicate_hashes` table, keyed by the file's stat identity (path, size, mtime/ctime, inode), so unchanged files need no rehash after a restart. The state of a run lives in memory: after a restart the check has to be started again, and pages open on the same backend share that state.

**Year counts and filtering the results**

- Years come from the video file's **last modified time**, not the shooting or creation year; videos whose time cannot be determined fall under **Unknown Date**.
- The first number beside a year is how many videos the loaded library holds for it. The copy icon and number after it count the **videos confirmed as duplicates in that year within the current basic filter** — every copy included, not groups or surplus copies.
- Clicking the duplicate count shows only that year's confirmed results: the actual check scope is unchanged, progress is not cleared and no library-wide check is started. Sorting and the other basic filters still apply.
- Clicking an ordinary year button leaves the duplicate view and browses all of that year's matches; removing the `Duplicates` filter chip or using **Clear all** works too.
- A count of `0` is not clickable. It only means there are no confirmed results in the current scope, not that every video of that year has been checked.

**Locating copies**

The duplicate link sits at the **bottom-left** of a grid thumbnail, the duration at the bottom-right; list mode offers the same link. Clicking it reveals the copy in Windows Explorer. The reveal endpoint accepts only video ids the server resolves, never an arbitrary path.

The check only reads source files: it does not modify the database, and it never deletes, merges or hides a copy on its own. Whether to filter down to the duplicates is the user's decision.

## Requirements

- Node.js 22 or 24 LTS (22 minimum: `better-sqlite3` 13 requires it; 20 and 18 are not supported).
- Windows is the primary target (Explorer reveal, recycle bin).
- `ffmpeg-static` supplies the FFmpeg binary; hardware encoders are probed at runtime.
- Face models are loaded by `onnxruntime-node` on the server. The weights
  (`buffalo_l.zip`, 275 MiB) are not in the repository: on first use the
  server downloads them, trying the GitHub API asset endpoint first (its
  host and CDN answer on networks where plain github.com does not), then the
  release-page link, then `VIDEOVAULT_MODEL_URL` as a mirror. Every source —
  and every archive imported by hand — has to hash to the official package's
  SHA-256 (or to the digest named in `VIDEOVAULT_MODEL_SHA256`), and a mirror
  has to be `https://`, plain `http://` only on a loopback or private
  address. If no route works, import the archive from disk in Settings →
  Face Recognition Engine → "Import zip", or drop the extracted `.onnx`
  files into `data/models/` (about 16 MB + 166 MB) by hand.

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

On a NAS `/media` and `/data` are usually separate filesystems: deleting a video first copies it into `/data/trash` (a cross-device rename is impossible), so leave at least one file's worth of free space on the data volume. Entries stay restorable/permanently deletable from the Trash page. The container runs as root by default — the image deliberately fixes no user, because a bind mount keeps its owner and the right uid is whoever owns the media — so new subtitle/trash files are root-owned. To run as someone else, set `VIDEOVAULT_RUN_AS=1000:1000` (your actual uid:gid; the compose files pass it to the service as `user`) and make `/data` writable for it.

The compose files tag the image they build `videovault:<version>` (override with `VIDEOVAULT_IMAGE`), and the release gate refuses a tag that lags behind `package.json`. The tag moves with every release on purpose: `docker compose up -d` reuses an image whose tag already exists locally, so with an unchanged tag an upgraded checkout would keep running the previous version's code; `--build` always rebuilds. The compose files build their image on the host. The tag workflow that publishes one (`ghcr.io/angelowang-gh/videovault`) runs on the GitHub mirror only — Gitee runs no workflows — and builds a single platform, `linux/amd64`; any other platform is built on the host.

`npm run smoke` is the end-to-end check: it generates a 2-second clip with the bundled FFmpeg, boots a throwaway instance and verifies `/api/health`, the first scan, the thumbnail and the first ranged playback request, printing the local download-to-first-playback time. It exercises the same server code a container or portable package runs.

**systemd**

Install the app under `/opt/videovault`, create the `videovault` user and `/var/lib/videovault`, then use the template [deploy/videovault.service](deploy/videovault.service). It runs `node --import tsx server/index.ts` against the pre-built frontend and reads optional overrides from `/etc/videovault.env` (see [.env.example](.env.example)). The unit ships with `ProtectHome=true`: a library under `/home` is invisible to the service — set it to `false` or keep media in `/srv`, `/mnt`, etc. The media directory must be read-write for the `videovault` user, and the trash directory needs room for one file when it lives on a different filesystem than the media.

**Remote access (optional)**

Do not forward port 3001 on the router. Two supported routes: a **Tailscale private network** (use the `100.x` address directly, or `tailscale serve` for HTTPS on `*.ts.net`) and a **Caddy/Nginx TLS reverse proxy** that preserves the original Host and writes `X-Forwarded-For`. Both require an access password; a reverse proxy or `tailscale serve` also needs `VIDEOVAULT_TRUST_PROXY=1` and `VIDEOVAULT_ALLOWED_HOSTS`, otherwise remote clients are mistaken for the host machine. Full steps, the security checklist and troubleshooting are in [docs/remote-access.md](docs/remote-access.md) (English; the Chinese original is [docs/远程访问方案.md](docs/远程访问方案.md)), with templates in [deploy/compose.remote.yml](deploy/compose.remote.yml) and [deploy/Caddyfile](deploy/Caddyfile).

**Windows portable package**

Run `npm run package:win` on a Windows host with Node 22+. The output in `release/VideoVault-<version>-win-x64/` bundles `node.exe`, the built frontend, the server and production dependencies. Double-click **Start VideoVault.vbs** to start it without a console window and open the browser once `/api/health` responds; `VideoVault.cmd` does the same with visible output. The package ships `build-info.json` (commit, build time, SHA-256 of every `dist/` file) and the server refuses to start when `dist/` does not match it — replace a frontend by rebuilding the package, never by copying another build's `dist/`. Runtime data stays in `data/` inside the package folder.

To hand a build to someone else, run `npm run release:win`: one command builds, packages and zips `release/VideoVault-v<version>-win-x64.zip` (about 97 MB — a single Gitee attachment; PowerShell is the fallback compressor), then writes the matching `.sha256` and `RELEASE-NOTES-<version>.md` taken from that version's `CHANGELOG.md` section. The tag-triggered GitHub workflow performs the same steps; the script covers manual releases on Gitee.

**Monitoring (Prometheus, optional)**

Scrape `http://127.0.0.1:3001/api/metrics` (Prometheus text format). Three callers may read it: the host machine, a signed-in browser session, and a scraper presenting `VIDEOVAULT_METRICS_TOKEN` as a Bearer token. A Prometheus on the same machine needs nothing; one on another machine needs the variable set on the server (16 characters or more) and an `authorization: type: Bearer` block in its scrape config. The token opens that one read-only endpoint and nothing else.

What it exports: liveness and memory, request counts by status class, a **request-latency histogram by route template** `videovault_http_request_duration_seconds` (covering requests under `/api` and `/video-stream`; the labels are `method` and `route` only — a video id in a path never becomes a label; `histogram_quantile` gives the P95), `videovault_videos_total` (the same count as `/api/videos`: videos on an offline disk or in an unreadable subfolder are not included), unreachable scan paths, database writability, the transcode queue and its failures, free space on the data volume, and the backup timestamps (read back from the newest backup file at startup, so a restart does not reset them). The cache byte counts are those of the **last cache census**, and `videovault_cache_census_timestamp_seconds` says when it ran (0 until the first one): a scrape reports the census, it does not start one.

Two templates ship with it: [deploy/prometheus.yml](deploy/prometheus.yml) (the scrape config, with the off-host variant written out) and [deploy/alerts.yml](deploy/alerts.yml) (7 rules: down, database not writable, data volume under 5% free, a scan path unreachable, newest backup older than 48 h, memory growing, API P95 above 2 s; the thresholds are in the expressions — change them to fit the installation).

The rules are tested, not only shipped: [deploy/alerts.test.yml](deploy/alerts.test.yml) runs each of the seven through the rule engine Prometheus itself uses (`promtool test rules deploy/alerts.test.yml`). A rule has to fire on the scrapes that should fire it and stay quiet on the rest — a one-minute restart, 6% free, a fresh backup — with the time it waits and the text it renders both compared. Change a threshold or a `for` and this test goes red with it; update the expectation to match what you meant.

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
| `VIDEOVAULT_MODEL_URL` | unset | Custom (mirror) download URL for the face model package; tried after the two built-in sources, for intranets and restrictive networks. Must be `https://` — plain `http://` only on a loopback or private address — and must serve the official package byte for byte |
| `VIDEOVAULT_MODEL_SHA256` | unset | Replaces the official SHA-256 the face model package is checked against (downloads and imports alike). Set it only to install a package of your own that you vouch for: a 64-digit digest |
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

**Changed a drive letter, the machine or a folder name?** A video's id is a hash of its full absolute path, so pointing the scan path at the new location and rescanning strands every record — tags, ratings, progress, faces, collections and watch history — under ids that no longer match, and the orphan cleanup (which scrubs the daily backups as well) would then destroy them for good. Remap first: the arrow button beside the folder in Settings → Video folders ("Re-attach metadata to a moved folder"; host-only, `POST /api/scan-paths/remap`) picks the folder's new location and migrates the recorded ids to it before the next scan, with the machinery a batch move uses, so nothing detaches. Video files are never moved by it — only ids, the snapshot, the configured scan paths and the per-id disk caches. A drive-letter change and a case-only rename both work; a failure rolls the whole operation back. A video that is not at the new location is never guessed at: while any is missing the job ends `blocked` with nothing written — finish the copy and click *Check again* in the same dialog. Only when the missing files are not coming does *Remap the N found* (`force: true`) commit the videos that are there; the others keep their records under the old id, are listed in the orphan report at once, and should such a file turn up later it comes in as a new video without its metadata. Copy first, remap, then delete the old folder: a move that deletes source files as it goes loses the snapshot rows of the files that have already left, and no remap recovers those.

## Development

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:components   # Vitest + Testing Library, with coverage
npm run test:integration
npm run build
npm run test:e2e          # Playwright; build first, runs Chromium + WebKit + four Pixel 7 tests
npm run test:all          # the release gate: typecheck, lint, i18n:check, release preflight, npm test, build, E2E, smoke
```

Frontend: React 19, React Router 7, Vite 8, Tailwind CSS 4. Backend: Express 5, better-sqlite3, FFmpeg, onnxruntime-node.

## Notes

**Interface language.** The UI is English-first: source strings, code comments and the settings panel are written in English, and the Chinese dictionary grows one slice at a time. This is a deliberate scope choice for a single-family tool, not a promise of a fully localised interface. The setting says so: it is labelled "Navigation, settings & actions language (Beta)", and the line under it lists what follows the choice — the main tabs, the Settings panel, the Appearance and About sections, the Undo notice, the confirmation buttons, notification dismissals and the batch action bar — while the library, the player, the lists and the longer descriptions stay in English. New copy is guarded by `npm run i18n:check`: every `t()` key must exist in both languages with matching placeholders, and a missing translation fails CI instead of silently falling back to English.

**Single-family network.** VideoVault is not a multi-user product. It has one household password plus an optional manager password, and profiles are a convenience switch without authentication: anyone who can open the app can switch to any profile. That is the intended boundary — it keeps accidental deletions away from family members, while real per-user accounts are left to a future version.

The Chinese [README.md](README.md) carries the same sections; the two are meant to stay in sync, so a feature change belongs in both.
