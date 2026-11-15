# VideoVault

VideoVault is a local-first video library manager that runs in the browser. Point it at folders on your machine or a mounted NAS; it indexes the videos, generates thumbnails and scene chapters, and lets you browse, search, tag, rate and play them — including formats the browser cannot decode on its own.

## Features

- **Multi-folder scanning** with incremental refresh, move detection (size + filename similarity) and an orphan report for records whose files are gone.
- **Thumbnails and chapters**: FFmpeg thumbnails, instant random preview shots, then background scene-detection chapters (up to 36 per video, 1280 px wide). Each cut is a real chapter; continuous shots keep the random set.
- **Playback**: resume positions, watch history and stats, next-episode autoplay for `S01E02`-style series, playlists, shuffle over the whole filtered scope.
- **Unsupported codecs**: on-the-fly HLS transcode (first segment plays immediately, cached for later), plus a lossless MP4 remux for FLV/MKV/AVI containers.
- **Web-copy transcode**: one-click H.264/AAC copy next to the source, with a serial background queue, hardware encoder detection and per-job progress.
- **Faces**: server-side detection and clustering, manual merge review, filename/subtitle name suggestions. It never infers a real identity from a face.
- **Organisation**: tags, ratings, country/scene/person facets, collections, batch edits, duplicate detection (size groups + full SHA-256) over the current filter.
- **Trash**: files move to the OS recycle bin, and the app keeps a restorable record including tags, rating, progress and playlists.
- **Persistence**: SQLite (WAL) with verified rotating backups, integrity checks, and recovery when a restore is interrupted.
- **Access control**: optional password for network clients; destructive and host-local actions stay disabled off the host machine.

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

Production:

```bash
npm start        # same as: npm run build && tsx server/index.ts
```

Open <http://localhost:3001>. Override the port with `PORT`.

> Do not deploy a copied `dist/` from an older build: `public/sw.js`, the icons and other non-hashed assets are only synced into `dist/` at build time. To reuse an existing build deliberately, run `npx tsx server/index.ts`.

## LAN access

- The server listens on every interface; other devices use `http://<host-ip>:3001`.
- Set an access password in Settings to require sign-in from the network.
- Host-only actions (delete, screenshot generation, transcoding, backup restore, …) answer 403 elsewhere.

## Data

Everything lives under `data/` beside the project: `videovault.db` (SQLite, WAL mode) with its `-wal` and `-shm` companions, `models/` (the ONNX face models), `subtitles/`, the derived caches (`thumbnails/`, `shots/`, `faces/`, `remuxed/`, `hls/`), rotating `.bak-*` database backups with `<name>.manifest.json`, and `job-journal.json` for interrupted background work.

The automatic backup contains only the database plus the cache manifest and job journal. Thumbnails, shots, faces, remuxed files, HLS and subtitles are rebuildable caches; **`models/` is not** — it is a ~191 MB download an offline machine cannot fetch again, so keep a copy of it.

For a full disaster recovery, stop the server first (or make sure nothing is writing), then copy the whole `data/` directory. Copying `videovault.db` alone while the server runs is unsafe: committed rows may still live in `-wal`, and the three database files are not an atomic snapshot.

## Development

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration
npm run build
```

Frontend: React 18, React Router 7, Vite 6, Tailwind CSS 3. Backend: Express 4, better-sqlite3, FFmpeg, onnxruntime-node.

## Notes

See [README.md](README.md) for the full Chinese feature documentation.
