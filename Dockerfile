# =============================================================================
# Echoform Universal AI Agent Control Plane — Production Multi-Stage Dockerfile
# Builds shared, server, and web workspaces and runs as non-root `node` user.
# =============================================================================

# Stage 1: Install workspace dependencies and compile TypeScript + Vite bundle
FROM node:22-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm ci

COPY shared ./shared
COPY server ./server
COPY web ./web

RUN npm run build

# Stage 2: Minimal hardened production runtime
FROM node:22-alpine AS runner

ENV NODE_ENV=production
ENV PORT=4100
ENV HOST=0.0.0.0
ENV ECHOFORM_AUTH_MODE=enforced
ENV CLONER_DB_PATH=/app/server/data/cloner.sqlite
ENV CLONER_UPLOADS_DIR=/app/server/uploads

WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY server/package.json ./server/
COPY web/package.json ./web/

RUN npm ci --omit=dev --ignore-scripts \
  && npm cache clean --force

COPY --from=builder /app/shared/dist ./shared/dist
COPY --from=builder /app/server/dist ./server/dist
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /app/server/data /app/server/uploads \
  && chown -R node:node /app/server/data /app/server/uploads

USER node

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4100/api/ready || exit 1

CMD ["node", "server/dist/index.js"]
