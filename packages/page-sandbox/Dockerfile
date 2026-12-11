# @megabrain/page-sandbox — offline React 19 + Tailwind 4 + Page Kit + Electron 45.7.0 sandbox.
#
# Built ONCE in a zone with package registry access; runs in air-gap mode (--network none, --read-only).
# Pinned Electron version (45.7.0) matches megabrain-client desktop preview.

ARG NODE_IMAGE=node:22-bookworm-slim

# ---------------------------------------------------------------- build stage
FROM ${NODE_IMAGE} AS build
WORKDIR /opt/sandbox

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY template ./template
RUN npx tsc -p tsconfig.json \
 && rm -f template/node_modules && ln -s /opt/sandbox/node_modules template/node_modules \
 && cd template && SANDBOX_OUT_DIR=/tmp/template-dist node ../node_modules/vite/bin/vite.js build \
 && test -f /tmp/template-dist/index.html \
 && cd .. && rm -rf /tmp/template-dist /root/.npm

# ---------------------------------------------------------------- runtime stage (air-gap)
FROM ${NODE_IMAGE}

RUN apt-get update && apt-get install -y --no-install-recommends \
      tini \
      libgtk-3-0 libnss3 libasound2 libgbm1 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxrandr2 libxss1 libxtst6 libatk-bridge2.0-0 libcups2 \
      libpango-1.0-0 libcairo2 \
      fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 sandbox \
 && useradd --uid 10001 --gid 10001 --home-dir /tmp --shell /usr/sbin/nologin sandbox

COPY --from=build --chown=root:root /opt/sandbox /opt/sandbox

ENV HOME=/tmp \
    XDG_CONFIG_HOME=/tmp/.config \
    XDG_CACHE_HOME=/tmp/.cache \
    NODE_ENV=production \
    SANDBOX_SOCKET=/run/sandbox/api.sock \
    SANDBOX_APP_DIR=/workspace/app \
    SANDBOX_BUILD_DIR=/workspace/build \
    SANDBOX_OUT_DIR=/workspace/out \
    SANDBOX_TEMPLATE_DIR=/opt/sandbox/template \
    SANDBOX_NODE_MODULES=/opt/sandbox/node_modules \
    SANDBOX_NODE_BIN=node \
    ELECTRON_DISABLE_SECURITY_WARNINGS=1 \
    ELECTRON_NO_UPDATER=1

USER 10001:10001
WORKDIR /workspace

ENTRYPOINT ["/usr/bin/tini", "--", \
  "/opt/sandbox/node_modules/electron/dist/electron", \
  "--no-sandbox", "--ozone-platform=headless", "--disable-gpu", "--disable-dev-shm-usage", \
  "--disable-component-update", "--disable-background-networking", "--no-pings", \
  "/opt/sandbox/dist/server.js"]
