# HomeDecor Studio — Dedicated Background Worker Container
# Deploy either as an independent managed Node worker (exact 30s cadence, Preview + Prod)
# OR under Vercel Daemons (Public Beta — Production deployments only; requires root context).
# Node 24 Active LTS aligns with root Dockerfile and local qualification runtime (v24.12.0).
FROM node:24-slim

ENV NODE_ENV=production
ENV TZ=Asia/Ho_Chi_Minh

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional && npm cache clean --force

COPY src/ ./src/
COPY database/ ./database/

RUN useradd --system --create-home --shell /usr/sbin/nologin hdsworker && chown -R hdsworker:hdsworker /app
USER hdsworker

# Handles SIGTERM gracefully inside src/worker.js (30s poll interval, MySQL GET_LOCK coordinated)
CMD ["node", "src/worker.js"]
