# syntax=docker/dockerfile:1
#
# Three stages keep the runtime image free of compilers and dev dependencies.
# The three native prerequisites (better-sqlite3, onnxruntime-node,
# ffmpeg-static) are installed here, so a NAS user never needs Node or a
# toolchain on the host.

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

VOLUME ["/data", "/media"]
EXPOSE 3001

# node:22 ships fetch; no curl/wget needed in the slim image.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "tsx", "server/index.ts"]
