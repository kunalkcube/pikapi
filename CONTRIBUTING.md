# Contributing to Pikapi

Pikapi is a TypeScript monorepo managed with `pnpm` workspaces and Node.js 22+.

## Development Setup

```bash
# Prerequisites: Node.js >= 22, pnpm >= 10, PostgreSQL 16 + pgvector, Redis 7
pnpm install
cp .env.example .env
pnpm db:migrate
```

Run services in separate terminals during local development:

```bash
pnpm --filter @pikapi/api dev
pnpm --filter @pikapi/web dev
```

## Verification Gate

Every pull request must pass the full CI verification suite with zero warnings and zero errors:

```bash
make verify
# equivalent to:
# pnpm build && pnpm typecheck && pnpm lint && pnpm test
```

Additional checks when touching relevant areas:

- **AI guardrails / prompts / retriever**: `pnpm eval`
- **Web cockpit UI flows**: `pnpm --filter @pikapi/web test:e2e`
- **Shell scripts**: `bash -n install.sh scripts/*.sh`
- **Docker Compose**: `docker compose config --quiet && docker compose -f docker/compose.kcube.yml config --quiet`

## Code Standards

- **Strict TypeScript**: No untyped `any`, no suppressed lint rules without a documented reason, and Zod validation at every external boundary.
- **Database changes**: Update `packages/db/src/schema.ts`, generate a Drizzle SQL migration via `pnpm db:generate`, and verify idempotency with `packages/db/tests/migration-schema.test.ts`.
- **Web Cockpit design system**: Preserve the monolithic `#0f0f0f` / `#000000` / `#181818` surface hierarchy, `#0007cd` / `#4d6bff` accent discipline, and strict `2px` border radius.
- **No secrets or personal identifiers**: Never hardcode private IPs, personal email addresses, or credentials in source, tests, or Docker manifests.

## Commit Style

Use Conventional Commits:

- `feat(scope): ...`
- `fix(scope): ...`
- `refactor(scope): ...`
- `docs(scope): ...`
- `chore(scope): ...`
