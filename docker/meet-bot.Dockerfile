# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS base

ENV DEBIAN_FRONTEND=noninteractive \
    PNPM_HOME="/pnpm" \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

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

RUN pnpm install --frozen-lockfile --filter @pikapi/meet-bot...

COPY packages/core packages/core
COPY packages/db packages/db
COPY packages/ai-client packages/ai-client
COPY packages/voice packages/voice
COPY packages/google packages/google
COPY packages/transport packages/transport
COPY apps/meet-bot apps/meet-bot

RUN pnpm --filter @pikapi/meet-bot... build

# --- Runtime stage ---
FROM node:22-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192" \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium \
    DELEGATE_USER_DATA_DIR=/data/delegate-profile \
    PULSE_SINK=meet_out_sink \
    PULSE_SOURCE=agent_mic_source

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    pulseaudio \
    pulseaudio-utils \
    xvfb \
    x11vnc \
    novnc \
    websockify \
    tini \
    ca-certificates \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

RUN useradd --uid 1001 --create-home --shell /bin/bash pikapi \
    && mkdir -p /data/delegate-profile /etc/pulse/pikapi /run/user/1001/pulse \
    && chown -R pikapi:pikapi /data /run/user/1001 /etc/pulse/pikapi

WORKDIR /app

COPY --from=builder --chown=pikapi:pikapi /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=pikapi:pikapi /app/node_modules ./node_modules
COPY --from=builder --chown=pikapi:pikapi /app/packages ./packages
COPY --from=builder --chown=pikapi:pikapi /app/apps/meet-bot ./apps/meet-bot
COPY --chown=pikapi:pikapi docker/pulse/default.pa /etc/pulse/pikapi/default.pa

USER pikapi
ENV XDG_RUNTIME_DIR=/run/user/1001 \
    PULSE_RUNTIME_PATH=/run/user/1001/pulse

EXPOSE 6080

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "rm -f /tmp/pikapi-agent-mic.fifo \"${DELEGATE_USER_DATA_DIR:-/data/delegate-profile}\"/Singleton* && pulseaudio --daemonize=yes --exit-idle-time=-1 --file=/etc/pulse/pikapi/default.pa && exec node apps/meet-bot/dist/index.js"]
