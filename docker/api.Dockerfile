# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

RUN corepack enable

# --- Builder stage ---
FROM base AS builder
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/ai-client/package.json packages/ai-client/package.json
COPY packages/voice/package.json packages/voice/package.json
COPY packages/google/package.json packages/google/package.json
COPY packages/transport/package.json packages/transport/package.json
COPY evals/package.json evals/package.json
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/meet-bot/package.json apps/meet-bot/package.json

RUN pnpm install --frozen-lockfile --filter @pikapi/api...

COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/ai-client packages/ai-client
COPY packages/google packages/google
COPY apps/api apps/api

RUN pnpm --filter @pikapi/api... build

# --- Runtime stage ---
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192" \
    API_HOST="0.0.0.0" \
    API_PORT="4000"

RUN addgroup -S pikapi && adduser -S -G pikapi pikapi

WORKDIR /app

COPY --from=builder --chown=pikapi:pikapi /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=pikapi:pikapi /app/node_modules ./node_modules
COPY --from=builder --chown=pikapi:pikapi /app/packages ./packages
COPY --from=builder --chown=pikapi:pikapi /app/apps/api ./apps/api

USER pikapi

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4000/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/server.js"]
