# syntax=docker/dockerfile:1
#
# Self-contained test lab for rip4 (docker/README.md). Build from the repository root:
#
#   docker build -f docker/Dockerfile --target <stage> .
#
# Stages:
#   p4d     the pinned official p4d (toolchain.json), reference lab profile
#   seeder  Node + pinned p4: seeds a p4d with @rip4/testkit's deterministic depot
#   runner  everything the full suite needs: build tools, Node, pnpm, Vite+ (from the
#           lockfile), the pinned P4API and OpenSSL sources (hash-checked), libp4x built
#   e2e     runner + Playwright's Chromium for the web UI scripts
#
# Vendor binaries are fetched while building and checked against toolchain.json.
# They stay inside the images: never push these images to a public registry
# (p4 and p4d are not redistributable, AGENTS.md).

# Keep in step with package.json devEngines (runtime and packageManager).
ARG NODE_VERSION=26.14.0
ARG PNPM_VERSION=12.26.0
ARG DEBIAN=bookworm-slim
ARG UBUNTU=24.04

# --- pinned p4 / p4d -----------------------------------------------------------
FROM debian:${DEBIAN} AS tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl jq \
 && rm -rf /var/lib/apt/lists/*
COPY toolchain.json docker/fetch-p4.sh /build/
RUN /build/fetch-p4.sh /opt/rip4/tools /build/toolchain.json

# --- the lab server -----------------------------------------------------------
FROM debian:${DEBIAN} AS p4d
RUN groupadd --system perforce \
 && useradd --system --gid perforce --home-dir /p4 --create-home perforce \
 && mkdir -p /p4/root && chown perforce:perforce /p4/root
COPY --from=tools /opt/rip4/tools/p4 /opt/rip4/tools/p4d /usr/local/bin/
COPY docker/p4d-entrypoint.sh /usr/local/bin/rip4-p4d
USER perforce
WORKDIR /p4
ENV P4ROOT=/p4/root HOME=/p4 P4CONFIG= P4ENVIRO=/p4/.p4enviro P4TICKETS=/p4/.p4tickets
VOLUME /p4/root
EXPOSE 1666
HEALTHCHECK --interval=2s --timeout=5s --start-period=5s --retries=15 \
  CMD p4 -p 127.0.0.1:${P4D_PORT:-1666} -u dev -ztag info >/dev/null || exit 1
ENTRYPOINT ["rip4-p4d"]

# --- Node and pnpm, pinned ---------------------------------------------------------
FROM node:${NODE_VERSION}-${DEBIAN} AS node
ARG PNPM_VERSION
RUN npm install --global --no-fund --no-audit "pnpm@${PNPM_VERSION}" \
 && rm -rf /root/.npm

# Package manifests only, so `pnpm install` is cached until a manifest changes.
FROM debian:${DEBIAN} AS manifests
COPY . /src
RUN cd /src && find . -mindepth 1 \
      \( -path ./node_modules -o -path ./.lab -o -path ./refs \) -prune -o \
      -type f ! -name package.json ! -name pnpm-lock.yaml ! -name pnpm-workspace.yaml -print \
      | xargs -r rm -f \
 && find . -depth -type d -empty -delete

# --- seeder: testkit through Vite+'s TypeScript loader -------------------------------
FROM node AS seeder
COPY --from=tools /opt/rip4/tools /opt/rip4/tools
ENV RIP4_P4_TOOLS=/opt/rip4/tools RIP4_REMOTE_DIR=/lab CI=true
RUN mkdir -p /src /lab && chown node:node /src /lab
USER node
WORKDIR /src
COPY --from=manifests --chown=node:node /src ./
RUN pnpm install --frozen-lockfile
COPY --chown=node:node toolchain.json ./
COPY --chown=node:node packages/testkit packages/testkit
ENTRYPOINT ["node", "--import=vite-plus/register", "--disable-warning=ExperimentalWarning", "packages/testkit/src/cli.ts", "seed"]

# --- full-suite runner ------------------------------------------------------------
FROM ubuntu:${UBUNTU} AS runner
ARG DEBIAN_FRONTEND=noninteractive
# build-essential, cmake, perl, make: libp4x and its static OpenSSL (scripts/build-native.ts)
# git: tests that read the repository; tzdata: stable time zone
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential cmake make perl git ca-certificates curl unzip xz-utils tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && (userdel --remove ubuntu 2>/dev/null || true) \
 && useradd --create-home --uid 1000 rip4 \
 && mkdir -p /src /opt/rip4/tools && chown rip4:rip4 /src /opt/rip4/tools
COPY --from=node /usr/local/ /usr/local/
COPY --from=tools --chown=rip4:rip4 /opt/rip4/tools /opt/rip4/tools
ENV RIP4_P4_TOOLS=/opt/rip4/tools TZ=UTC CI=true PATH=/src/node_modules/.bin:$PATH
# Tests run as a regular user: as root, read-only workspace files would be writable.
USER rip4
WORKDIR /src

COPY --from=manifests --chown=rip4:rip4 /src ./
RUN pnpm install --frozen-lockfile

# P4API and OpenSSL sources (hash-checked; p4 and p4d are already present and re-verified).
COPY --chown=rip4:rip4 toolchain.json ./
COPY --chown=rip4:rip4 packages/testkit packages/testkit
RUN vpx packages/testkit/src/cli.ts fetch

COPY --chown=rip4:rip4 scripts/build-native.ts scripts/build-native.ts
COPY --chown=rip4:rip4 packages/p4-native/native packages/p4-native/native
RUN vpx scripts/build-native.ts

COPY --chown=rip4:rip4 . .
# web:build runs build too. Typecheck needs its apps/web/dist/embedded.ts
# (@rip4/web/embedded), and package:local embeds the page.
RUN vp run web:build
CMD ["docker/run-tests.sh", "suite"]

# --- web end-to-end runner ---------------------------------------------------------
FROM runner AS e2e
USER root
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN cd apps/web && ./node_modules/.bin/playwright install --with-deps chromium \
 && chmod -R a+rX /opt/ms-playwright \
 && rm -rf /var/lib/apt/lists/*
USER rip4
CMD ["docker/run-tests.sh", "e2e"]
