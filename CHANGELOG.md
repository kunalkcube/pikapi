# Changelog

All notable changes to Pikapi are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-27

### Added
- **One-command production installer (`install.sh`)**: Bootstraps `.env` with freshly generated cryptographic secrets (`0600`), builds images, runs migrations automatically, waits for health probes, and supports `--yes`, `--no-start`, `--upgrade`, `--status`, `--stop`, `--uninstall`, and `--purge-data`.
- **Root `docker-compose.yml` with automatic migrations**: Dedicated `migrate` init service runs `packages/db/dist/migrate.js` before `api` and `meet-bot` boot, with memory limits, `no-new-privileges`, and `json-file` log rotation.
- **Operational `Makefile` & production scripts**: Targets for lifecycle management (`quickstart`, `up`, `down`, `upgrade`, `health`, `backup`, `restore`) and CI verification (`verify`, `eval`). Added `scripts/backup-db.sh`, `scripts/restore-db.sh`, and `scripts/ops-health.sh`.
- **Observability & alerting**: Prometheus `/metrics` endpoint (loopback-restricted or `METRICS_TOKEN`-protected), unauthenticated `/health` / `/healthz` / `/readyz` probes, and optional `ALERT_WEBHOOK_URL` notifications for critical runtime events (`NEEDS_AUTH`, worker failures, crashes).
- **CI workflow (`.github/workflows/ci.yml`)**: Automated frozen-lockfile install, build, typecheck, ESLint, and unit tests on Node 22.
- **Web Cockpit (`apps/web`)**: Monolithic dark operational interface (`#0f0f0f` canvas, `#000000` recessed telemetry panes, `#0007cd` / `#4d6bff` accent, strict `2px` geometry) covering Today & Schedule, Live Cockpit with SSE transcripts & whisper/Tier-2 approval controls, Meetings Hub & cross-meeting Q&A, Context Vault & sensitivity guardrails, and custom Pikapi brand assets.
- **Autonomous Google Meet delegate (`apps/meet-bot`, `packages/transport`, `packages/voice`)**: Playwright Chromium worker with echo-free PulseAudio routing, Deepgram `nova-3` STT, Fish Audio primary TTS with Deepgram Aura-2 fallback, barge-in cancellation, canary auth health probe, dry-run tester, and time-boxed loopback noVNC Re-Auth Portal.
- **AI & Memory Engine (`packages/ai-client`)**: `verloc` / OpenAI-compatible client with `cf/clef` turn gate, hybrid pgvector + BM25 RRF retrieval, sensitivity firewall, T-15 min pre-call brief compiler, post-call synthesizer, and guardrail evaluation suite (`evals/`).
- **Repository governance**: Added `VERSION`, `LICENSE` (MIT), `SECURITY.md`, `CONTRIBUTING.md`, and `CHANGELOG.md`.
