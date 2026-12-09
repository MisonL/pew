# Node 26 LTS, pinned to the patch CI uses. Pin patch, not major: a floating
# tag resolves to whatever digest the local cache holds, and a build beside a
# pre-security-release cache (verified once on 22.23.3: it shipped a runtime
# with CVE-2026-111497, fixed in 22.23.4) ships the vulnerable decoder into an
# exposed container.
ARG NODE_VERSION=26.13.1
FROM node:${NODE_VERSION}-slim AS base

# Keep Bun for workspace installs/build scripts while pinning every Node.js
# execution in the build and runtime stages to the same supported major.
# Pin patch: floating oven/bun:1 broke frozen-lockfile across Bun minors.
COPY --from=oven/bun:1.4.4 /usr/local/bin/bun /usr/local/bin/bun

# --- Install dependencies ---
# Include all workspace package.json files so bun.lock stays consistent.
# Lifecycle scripts must run so platform-specific native addons (e.g. sharp's
# @img/sharp-linux-x64 binding) are properly installed.
FROM base AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
COPY packages/worker/package.json packages/worker/
COPY packages/worker-read/package.json packages/worker-read/
RUN bun install --frozen-lockfile

# --- Build ---
FROM base AS builder
WORKDIR /app
# `next build` phones home unless this is set; the runner stage sets it, the
# builder did not, so every image build sent a telemetry ping.
ENV NEXT_TELEMETRY_DISABLED=1

# Real Node.js is required for `next build` on linux/amd64. Bun's runtime
# resolver cannot load sharp's @img/sharp-linux-x64 native binding from inside
# Next.js's Turbopack page-data collection workers under bun's isolated install
# layout. The base image pins Node.js to the same supported major as the runner.
RUN node --version | grep -Eq '^v26\.'

COPY --from=deps /app ./
COPY . .
# next.config's headers() runs at BUILD time and its result is baked into
# routes-manifest.json — the standalone server reads that file and never
# re-evaluates the function. A deployment that opts out of secure cookies
# (intranet http) must therefore have USE_SECURE_COOKIES=false present here,
# or HSTS is baked in regardless of the runtime env.
ARG USE_SECURE_COOKIES=""
ENV USE_SECURE_COOKIES=${USE_SECURE_COOKIES}
# Build @pew/core with bun (pure TS, no native deps).
# Build @pew/web with real Node.js — see comment above.
RUN bun run --filter @pew/core build \
  && cd packages/web \
  && node ./node_modules/.bin/next build \
  && cd /app \
  && bun run scripts/fix-standalone-swc-helpers.ts --required

# --- Production image ---
FROM node:${NODE_VERSION}-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=builder --chown=node:node /app/packages/web/.next/standalone ./
COPY --from=builder --chown=node:node /app/packages/web/.next/static ./packages/web/.next/static
COPY --from=builder --chown=node:node /app/packages/web/public ./packages/web/public

USER node
RUN node -e "require('node:module').createRequire(require.resolve('./packages/web/node_modules/next'))('sharp')({ create: { width: 1, height: 1, channels: 4, background: '#fff' } }).png().toBuffer().then(() => console.log('Sharp ready'))"

# Provenance: overrides the base image's own OCI labels, which otherwise make
# `docker image inspect` report the Node builder's revision instead of pew's.
ARG PEW_REVISION=""
ARG PEW_VERSION=""
LABEL org.opencontainers.image.title="pew" \
      org.opencontainers.image.revision="${PEW_REVISION}" \
      org.opencontainers.image.version="${PEW_VERSION}" \
      org.opencontainers.image.source="https://github.com/MisonL/pew"

EXPOSE 7020
ENV PORT=7020
ENV HOSTNAME="0.0.0.0"

CMD ["node", "packages/web/server.js"]
