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

RUN pnpm install --frozen-lockfile --filter @pikapi/web...

COPY packages/core packages/core
COPY apps/web apps/web

ARG API_INTERNAL_URL=http://api:4000
ENV API_INTERNAL_URL=$API_INTERNAL_URL
ENV NEXT_TELEMETRY_DISABLED=1

RUN pnpm --filter @pikapi/core build && pnpm --filter @pikapi/web build

# --- Runtime stage ---
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=160" \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME="0.0.0.0" \
    PORT="3000"

RUN addgroup -S pikapi && adduser -S -G pikapi pikapi

WORKDIR /app

COPY --from=builder --chown=pikapi:pikapi /app/apps/web/.next/standalone ./
COPY --from=builder --chown=pikapi:pikapi /app/apps/web/.next/static ./apps/web/.next/static

USER pikapi

EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/login').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/web/server.js"]
