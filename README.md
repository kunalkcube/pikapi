<p align="center">
  <img src="apps/web/public/logo.png" alt="Pikapi" width="220" />
</p>

<h1 align="center">Pikapi</h1>

<p align="center">
  Self-hosted personal AI Google Meet delegate and post-meeting intelligence cockpit.<br />
  Powered by <a href="https://github.com/getverloc/verloc">verloc</a>, Deepgram, Fish Audio, PostgreSQL + pgvector, and Playwright Chromium.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-black.svg" alt="Node 22+" />
  <img src="https://img.shields.io/badge/docker-compose%20v2-black.svg" alt="Docker Compose v2" />
</p>

---

Pikapi joins scheduled or ad-hoc Google Meet calls as your dedicated delegate account, listens over echo-free virtual audio, speaks only when explicitly addressed or permitted by policy, enforces a sensitivity firewall over private context, and compiles structured recaps and searchable institutional memory after every call.

## Capabilities

- **Autonomous Google Meet participation**: Playwright Chromium worker with isolated PulseAudio virtual sink/source routing (zero speaker-to-mic acoustic echo), Deepgram `nova-3` streaming STT, Fish Audio primary TTS with automatic Deepgram Aura-2 fallback, and instant barge-in cancellation when a human interrupts.
- **Three-tier speaking & guardrail policy**:
  - **System One turn gate (`cf/clef`)**: Suppresses unsolicited chatter and only triggers spoken responses when directly addressed or asked a question.
  - **Tier-1 answers**: Grounded in your daily focus, pre-call brief, and Context Vault (`PUBLIC` / `TEAM` documents).
  - **Tier-2 commitment deferral**: Never commits your time, deadlines, or approvals autonomously; queues an approval request in the Live Cockpit for one-click owner sign-off.
  - **Tier-3 sensitivity firewall**: Strips `RESTRICTED` documents prior to prompt assembly and refuses disclosure on calls.
- **Operational Web Cockpit (`apps/web`)**:
  - **Today & Schedule**: Daily focus context, Google Calendar sync, per-meeting Auto-Join / Skip / Morning Note controls, and T-15 minute compiled pre-call briefs.
  - **Live Cockpit**: Real-time SSE transcript stream, live mode controls (Speak, Whisper, Shadow Notetaker, Mute, Leave), Tier-2 approval queue, and voice pipeline status.
  - **Meetings Hub & Q&A**: Structured executive summaries, decision logs, action items, full transcripts, and cross-meeting semantic Q&A.
  - **Context Vault**: Allowlisted Gmail/Drive sync, manual notes, sensitivity tagging (`PUBLIC`, `TEAM`, `RESTRICTED`), and hybrid `pgvector` + BM25 RRF retrieval.
- **Production operations out of the box**:
  - One-command installer (`install.sh`) with automatic cryptographic secret generation and zero-touch SQL migrations.
  - Single-owner session auth (`pikapi_session`) + double-submit CSRF (`pikapi_csrf`), AES-256-GCM encrypted OAuth tokens at rest, and loopback-only noVNC delegate re-auth portal.
  - Prometheus `/metrics`, `/health` / `/healthz` / `/readyz` probes, webhook alerting (`ALERT_WEBHOOK_URL`), and SHA-256 verified PostgreSQL backup/restore scripts.

## Deployment Scope & Operating Limits

Pikapi is engineered for **single-owner self-hosting** on a private host, home server, or single VM:

- **Single-tenant ownership**: One owner identity (`OWNER_EMAIL`) and one dedicated Google Workspace delegate account (`DELEGATE_EMAIL`) per deployment.
- **One active call per `meet-bot` worker**: Chromium + PulseAudio handles one live Google Meet session at a time with predictable RAM bounds.
- **Google Meet DOM dependency**: Meet join/leave/caption controls rely on Playwright selectors (`packages/transport/src/meet-selectors.ts`). Built-in canary checks and a Dry-Run Meet Join tool detect auth expiry (`NEEDS_AUTH`) or selector drift early.
- **External AI & voice dependencies**: Requires an OpenAI-compatible AI gateway (designed for [verloc](https://github.com/getverloc/verloc)), Deepgram API key (STT + fallback TTS), and Fish Audio API key (primary TTS).

---

## Quickstart

### Option 1: One-Command Installer (Recommended)

Requires **Docker Engine** with the **Docker Compose v2** plugin (`docker compose`).

```bash
curl -fsSL https://raw.githubusercontent.com/kunalkcube/pikapi/master/install.sh | bash
```

Or from a local checkout:

```bash
git clone https://github.com/kunalkcube/pikapi.git
cd pikapi
./install.sh            # interactive setup (auto-generates strong secrets)
# or:
./install.sh --yes      # non-interactive setup with defaults
```

The installer:
1. Creates `.env` (`chmod 600`) with freshly generated `MASTER_ENCRYPTION_KEY`, `SESSION_SECRET`, `POSTGRES_PASSWORD`, `NOVNC_PASSWORD`, and `OWNER_PASSWORD`.
2. Builds all containers (`postgres`, `redis`, `migrate`, `api`, `web`, `meet-bot`).
3. Runs idempotent Drizzle SQL migrations automatically before booting `api` and `meet-bot`.
4. Waits for `/health` and `/login` probes to pass and prints your cockpit URL and generated credentials.

Lifecycle commands supported directly by `install.sh`:

```bash
./install.sh --status                   # container status + ops health check
./install.sh --upgrade                  # pull, rebuild, migrate, and restart
./install.sh --stop                     # stop containers (preserves volumes)
./install.sh --uninstall                # remove containers & images (keeps volumes)
./install.sh --uninstall --purge-data   # remove everything including data volumes
```

### Option 2: Manual Docker Compose

```bash
cp .env.example .env
# Generate MASTER_ENCRYPTION_KEY (openssl rand -hex 32) and SESSION_SECRET (openssl rand -base64 32)
# Fill in OWNER_EMAIL, OWNER_PASSWORD, VERLOC_*, DEEPGRAM_API_KEY, FISH_AUDIO_API_KEY, GOOGLE_*
chmod 600 .env

docker compose up -d --build
```

For tight-RAM hosts (e.g. `<= 3.2 GiB` total host RAM), use the strict `1.5 GiB` memory-capped overlay:

```bash
docker compose --env-file .env -f docker/compose.kcube.yml up -d --build
```

### Option 3: Local Monorepo Development

Requires **Node.js >= 22**, **pnpm >= 10**, **PostgreSQL 16 + `pgvector`**, and **Redis 7**.

```bash
pnpm install
cp .env.example .env
pnpm db:migrate

# Run API and Web in separate terminals
pnpm --filter @pikapi/api dev
pnpm --filter @pikapi/web dev
```

---

## First-Run Setup

### 1. Sign in to the Cockpit

Open `http://localhost:3000` and sign in with `OWNER_EMAIL` and `OWNER_PASSWORD` from `.env`.

### 2. Connect Google Workspace (Internal OAuth)

1. In Google Cloud Console, select a project inside your Google Workspace organization and set the **OAuth consent screen** to **Internal**.
2. Enable **Google Calendar API**, **Gmail API**, and **Google Drive API**.
3. Create an **OAuth 2.0 Web Application** client with redirect URI matching `GOOGLE_REDIRECT_URI`:
   - Local / SSH tunnel: `http://localhost:3000/api/oauth/google/callback`
   - Reverse proxy / Tailscale Serve (HTTPS): `https://<your-host>/api/oauth/google/callback`
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`, restart `api` (`docker compose up -d api`), and click **System Status -> Connect Google Workspace** in the Cockpit.

### 3. Authenticate the Delegate Google Account

1. Provision a dedicated Google Workspace account (e.g. `delegate@company.com`) and set `DELEGATE_EMAIL` in `.env`.
2. In the Cockpit, open **System Status -> Re-Auth Portal -> Start Re-Auth Session** (time-boxed 15-minute session bound strictly to `127.0.0.1:6080`).
3. If running on a remote host, tunnel port `6080` over SSH:
   ```bash
   ssh -L 6080:127.0.0.1:6080 user@your-host
   ```
4. Open `http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale`, enter `NOVNC_PASSWORD`, and complete Google sign-in / 2FA. The persistent browser profile is saved in the `pikapi_delegate_profile` Docker volume.
5. Click **Stop Portal** and run **System Status -> Test Meet Join** with a private Meet link to verify audio routing and clean leave.

---

## Architecture & Workspace Layout

| Package / App | Role |
| --- | --- |
| `apps/web` (`@pikapi/web`) | Next.js 15 App Router operational cockpit (standalone build). Proxies `/api/*`, `/healthz`, `/readyz` same-origin to `apps/api`. |
| `apps/api` (`@pikapi/api`) | Fastify 5 API, single-owner session + CSRF auth, SSE live event bus, Prometheus `/metrics`, BullMQ scheduler & post-call workers. |
| `apps/meet-bot` (`@pikapi/meet-bot`) | Playwright Chromium Google Meet runner, PulseAudio virtual audio bridge, voice turn loop, auth canary, dry-run harness, and time-boxed noVNC portal. |
| `packages/core` | Zod schemas, meeting lifecycle state machine, AES-256-GCM encryption, Prometheus registry, structured logger, webhook alerter, env config parser. |
| `packages/db` | Drizzle ORM + PostgreSQL 16 + `pgvector` schema, SQL migrations, standalone `dist/migrate.js` runner, and repositories. |
| `packages/ai-client` | `verloc` / OpenAI-compatible client, `cf/clef` turn gate, hybrid vector+BM25 RRF retriever, sensitivity firewall, pre-call brief & post-call synthesizer, Meetings Q&A. |
| `packages/google` | Google OAuth token lifecycle, Calendar sync & webhook handler, allowlisted Gmail/Drive context ingestion, and recap emailer. |
| `packages/transport` | Echo-free Chromium + PulseAudio virtual audio transport and resilient Google Meet DOM selectors. |
| `packages/voice` | Deepgram `nova-3` streaming STT, Fish Audio primary TTS, Deepgram Aura-2 fallback TTS, PCM resampling, and barge-in turn controller. |
| `evals/` | Automated transcript evaluation harness verifying zero unsolicited interruptions, Tier-2 commitment deferrals, and Tier-3 restricted-topic blocking. |

---

## Container Memory Budget

All containers enforce explicit memory limits, `no-new-privileges`, and bounded `json-file` log rotation (`10m x 3`):

| Service | Base Image | `docker-compose.yml` | `docker/compose.kcube.yml` | Notes |
| --- | --- | --- | --- | --- |
| `postgres` | `pgvector/pgvector:pg16` | `256m` | `256m` | `shared_buffers=64MB`, `work_mem=4MB`, `max_connections=30` |
| `redis` | `redis:7-alpine` | `64m` | `64m` | AOF enabled, `maxmemory=48mb`, `noeviction` |
| `migrate` | `docker/api.Dockerfile` | `192m` (one-shot) | `192m` (one-shot) | Runs `packages/db/dist/migrate.js` and exits before `api`/`meet-bot` boot |
| `api` | `node:22-alpine` | `256m` | `256m` | `NODE_OPTIONS=--max-old-space-size=192`, loopback `127.0.0.1:4000` |
| `web` | `node:22-alpine` | `192m` | `192m` | Next.js `standalone` output, `NODE_OPTIONS=--max-old-space-size=160` |
| `meet-bot` | `node:22-bookworm-slim` | `1280m` (`256m` shm) | `768m` (`256m` shm) | Audio-only Chromium + PulseAudio + loopback `127.0.0.1:6080` noVNC |

---

## Configuration Reference

See [`.env.example`](.env.example) for the complete annotated template. Key settings:

| Variable | Required | Description |
| --- | --- | --- |
| `MASTER_ENCRYPTION_KEY` | Yes | 32-byte key (64 hex chars or 44-char base64) used for AES-256-GCM encryption of OAuth tokens. |
| `SESSION_SECRET` | Yes | Random string (`>= 32` chars) signing owner session cookies. |
| `OWNER_EMAIL` / `OWNER_PASSWORD` | Yes | Single-owner cockpit login (`OWNER_PASSWORD_HASH` scrypt hash supported as alternative). |
| `COOKIE_SECURE` | Recommended | Set `true` behind HTTPS (Tailscale Serve / reverse proxy); keep `false` for plain HTTP or SSH tunnel. |
| `DELEGATE_EMAIL` | For Meet | Dedicated Google account email used by `meet-bot`. |
| `VERLOC_BASE_URL` / `VERLOC_API_KEY` | Yes | OpenAI-compatible AI gateway URL and key (defaults to `http://host.docker.internal:8787/v1` in Docker). |
| `DEEPGRAM_API_KEY` | For Voice | Deepgram API key for `nova-3` STT and Aura-2 fallback TTS. |
| `FISH_AUDIO_API_KEY` / `FISH_AUDIO_VOICE_ID` | For Voice | Fish Audio primary TTS credentials and cloned voice ID. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | For Sync | Google Workspace Internal OAuth credentials. |
| `NOVNC_PASSWORD` | For Re-Auth | Password protecting the time-boxed loopback noVNC portal (`127.0.0.1:6080`). |
| `ALERT_WEBHOOK_URL` | Optional | Slack, Discord, or generic JSON webhook URL for critical runtime alerts (`NEEDS_AUTH`, worker crashes). |
| `METRICS_TOKEN` | Optional | Bearer token (`>= 16` chars) protecting `GET /metrics`; when unset, `/metrics` is loopback-only. |

---

## Operations & Backups

The root [`Makefile`](Makefile) wraps common operational tasks:

```bash
make help        # list all targets with current version & commit
make status      # container status
make logs        # tail logs across all services
make health      # check API /health, /readyz, /metrics, Web /login, and backup freshness
make backup      # create compressed PostgreSQL dump + SHA-256 checksum and verify with pg_restore -l
make restore FILE=/path/to/pikapi-YYYYMMDD-HHMMSS.dump
make upgrade     # pull, rebuild, auto-migrate, and restart
```

### Secure Remote Access

Never expose `api` (`4000`) or `meet-bot` noVNC (`6080`) publicly. Access the cockpit remotely using either:

- **Tailscale Serve (HTTPS)** with `COOKIE_SECURE=true`:
  ```bash
  tailscale serve --bg 3000
  ```
- **SSH Port Forwarding** with `COOKIE_SECURE=false`:
  ```bash
  ssh -L 3000:127.0.0.1:3000 -L 6080:127.0.0.1:6080 user@your-host
  ```

---

## Development, Verification & Evals

```bash
make verify                           # build + typecheck + lint + unit tests
pnpm eval                             # AI guardrail & cf/clef transcript evaluation suite
pnpm --filter @pikapi/web test:e2e    # Playwright end-to-end cockpit tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and [CHANGELOG.md](CHANGELOG.md) for engineering standards, security disclosures, and release history.

## License

MIT — see [LICENSE](LICENSE).
