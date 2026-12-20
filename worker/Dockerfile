# HomeDecor Studio — Dedicated Background Worker Container
# Deploy either as an independent managed Node worker (exact 30s cadence, Preview + Prod)
# OR under Vercel Daemons (Public Beta — Production deployments only; requires root context).
# Multi-stage node:24-alpine matches root Dockerfile and strips unused npm/corepack/yarn at runtime.
FROM node:24-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional && npm cache clean --force

FROM node:24-alpine AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh

RUN apk upgrade --no-cache \
    && apk add --no-cache tzdata ca-certificates \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
              /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /opt/yarn-*

WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/
COPY --chown=node:node database/ ./database/

USER node

STOPSIGNAL SIGTERM

# Handles SIGTERM gracefully inside src/worker.js (30s poll interval, MySQL GET_LOCK coordinated)
CMD ["node", "src/worker.js"]
