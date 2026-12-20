# HomeDecor Studio — Production Release Candidate Container Image
# Target: Linux runtime with real PID 1 POSIX SIGTERM delivery (exec-form CMD, non-root user)
# Node 24 Active LTS aligns with local qualification runtime (v24.12.0); engines allows >=22.0.0.
FROM node:24-slim AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Ho_Chi_Minh \
    HOST=127.0.0.1 \
    PORT=3100

# Install tzdata so Linux glibc honors TZ=Asia/Ho_Chi_Minh (+07:00) deterministically
RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional && npm cache clean --force

COPY src ./src
COPY database ./database
COPY ops/scripts/verify_odg06_assets.js ./ops/scripts/verify_odg06_assets.js

# Drop privileges to built-in non-root node user
RUN chown -R node:node /app
USER node

EXPOSE 3100

STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/health/live').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Exec-form CMD ensures node runs as PID 1 and receives SIGTERM directly for graceful shutdown
CMD ["node", "src/server.js"]
