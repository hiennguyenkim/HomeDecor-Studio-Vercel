# HomeDecor Studio — Production Release Candidate Container Image
# Target: Linux runtime with real PID 1 POSIX SIGTERM delivery (exec-form CMD, non-root user)
# Multi-stage node:24-alpine eliminates Debian unfixed OS CVEs and removes unused npm/corepack/yarn
# (resolving npm/node_modules/tar HIGH CVEs while keeping pure-JS runtime + tzdata + TLS CA bundle).
FROM node:24-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional && npm cache clean --force

FROM node:24-alpine AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh \
    HOST=127.0.0.1 \
    PORT=3100

# Patch Alpine packages, install tzdata (+07:00) & ca-certificates (TiDB TLS), and strip unused package managers
RUN apk upgrade --no-cache \
    && apk add --no-cache tzdata ca-certificates \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
              /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /opt/yarn-*

WORKDIR /app

COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node database ./database
COPY --chown=node:node ops/scripts/verify_odg06_assets.js ./ops/scripts/verify_odg06_assets.js

# Drop privileges to built-in non-root node user (uid 1000)
USER node

EXPOSE 3100

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Exec-form CMD ensures node runs as PID 1 and receives SIGTERM directly for graceful shutdown
CMD ["node", "src/server.js"]
