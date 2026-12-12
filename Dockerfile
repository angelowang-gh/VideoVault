# syntax=docker/dockerfile:1
#
# Three stages keep the runtime image free of compilers and dev dependencies.
# The three native prerequisites (better-sqlite3, onnxruntime-node,
# ffmpeg-static) are installed here, so a NAS user never needs Node or a
# toolchain on the host. The production tree is then cut to the same server
# whitelist the Windows package uses, instead of shipping every frontend
# library and every platform's native binaries.

# --- 1. production dependencies -------------------------------------------
# Built against the same base image as the runtime so the native .node addons
# match the Node ABI and glibc they will run on.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# One whitelist for both distributions: scripts/prune-node-modules.mjs is the
# same module scripts/package-windows.mjs uses. Without this, ~340 MB of
# unused frontend packages and other platforms' native binaries ride along in
# every image layer a NAS user pulls. This image is built for linux/amd64 only
# (release.yml), hence linux + x64 + glibc.
COPY scripts/prune-node-modules.mjs ./scripts/
RUN node scripts/prune-node-modules.mjs ./node_modules linux x64

# --- 2. frontend build + type check ---------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# --- 3. runtime ------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
# libgomp1 is the OpenMP runtime onnxruntime-node links against; tini reaps
# children and forwards SIGTERM so the existing graceful-shutdown path runs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libgomp1 tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data /media

# The data directory is derived from the working directory by default; the
# override below pins it to the volume instead of the container layer.
ENV NODE_ENV=production \
    PORT=3001 \
    VIDEOVAULT_DATA_DIR=/data

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json tsconfig*.json ./
COPY server ./server
# The API imports shared helpers (search parsing, series parsing, pinyin keys)
# from src/lib; without them the route modules fail to load at startup.
COPY src/lib ./src/lib

# The Windows packager runs the same two load probes on its pruned copy. A
# whitelist is only as good as the check that it did not cut something the
# server loads: fail the image build here, not on the user's NAS at startup.
# libgomp1 (installed above) is what the onnxruntime addon needs to load.
RUN node --eval "require('better-sqlite3'); require('onnxruntime-node'); require('ffmpeg-static'); console.log('[docker] native modules load OK')" \
 && mkdir -p /tmp/videovault-probe \
 && VIDEOVAULT_DATA_DIR=/tmp/videovault-probe node --import tsx --eval \
   "import('./server/app.ts').then(() => console.log('[docker] server modules load OK')).catch(err => { console.error(err); process.exit(1) })" \
 && rm -rf /tmp/videovault-probe

VOLUME ["/data", "/media"]
EXPOSE 3001

# No USER line, deliberately. The image cannot know which uid owns the media
# on the host: a bind mount keeps its owner, and what the app writes beside a
# video — a web copy, an uploaded subtitle, a trash copy — must not arrive
# root-owned on a share the family writes to under their own account, nor
# under an arbitrary uid the image picked. Fixing one here would also strand
# every install whose data directory this root-running container created.
# The deployment therefore chooses the user: VIDEOVAULT_RUN_AS in the compose
# files of this repository (passed as the service's `user`), or --user on
# docker run. Any uid works — the app writes nothing under /app, only under
# VIDEOVAULT_DATA_DIR and beside the media — once that directory is writable
# for it.

# node:22 ships fetch; no curl/wget needed in the slim image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "server/index.ts"]
