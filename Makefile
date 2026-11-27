# Pikapi — build, test, deploy, and operate
.DEFAULT_GOAL := help

COMPOSE       ?= docker compose
BASE_VER      := $(shell tr -d ' \t\r\n' < VERSION 2>/dev/null || echo 0.1.0)
EXACT_TAG     := $(shell git describe --tags --exact-match 2>/dev/null)
VERSION       ?= $(if $(EXACT_TAG),$(EXACT_TAG),v$(BASE_VER)-dev)
COMMIT        ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo none)

.PHONY: help quickstart install up down restart ps status logs migrate \
        build typecheck lint test verify check eval format \
        health backup restore upgrade version clean

help: ## Show available targets
	@printf 'Pikapi %s (%s)\n\n' '$(VERSION)' '$(COMMIT)'
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)

# --- Deployment & Lifecycle ---

quickstart: ## Interactive one-command setup, build, migrate, and start
	./install.sh

install: ## Non-interactive setup with auto-generated secrets and immediate start
	./install.sh --yes

up: ## Build and start all services via Docker Compose (auto-runs migrations)
	$(COMPOSE) up -d --build

down: ## Stop all containers (preserves persistent volumes)
	$(COMPOSE) down

restart: ## Restart running containers
	$(COMPOSE) restart

upgrade: ## Pull latest changes, rebuild, migrate, and restart
	./install.sh --upgrade

ps: ## Show Docker Compose container status
	$(COMPOSE) ps

status: ps ## Alias for ps

logs: ## Follow logs from all services
	$(COMPOSE) logs -f --tail=100

migrate: ## Run idempotent PostgreSQL migrations
	@if $(COMPOSE) ps --services --status running 2>/dev/null | grep -q '^postgres$$'; then \
		$(COMPOSE) run --rm migrate; \
	else \
		pnpm db:migrate; \
	fi

# --- Operations ---

health: ## Run production health check against API, /metrics, Web, and backups
	./scripts/ops-health.sh

backup: ## Create and verify a compressed PostgreSQL backup with SHA-256 checksum
	./scripts/backup-db.sh

restore: ## Restore PostgreSQL backup (usage: make restore FILE=/path/to/backup.dump)
	@test -n "$(FILE)" || (echo "Usage: make restore FILE=/path/to/pikapi-*.dump" >&2; exit 1)
	./scripts/restore-db.sh "$(FILE)" --confirm

# --- Development & Verification ---

build: ## Build all monorepo workspaces
	pnpm build

typecheck: ## Run TypeScript typechecking across all workspaces
	pnpm typecheck

lint: ## Run ESLint across all workspaces
	pnpm lint

test: ## Run unit test suites across all workspaces
	pnpm test

verify: ## Run full CI verification gate (build, typecheck, lint, test)
	pnpm build
	pnpm typecheck
	pnpm lint
	pnpm test

check: verify ## Alias for verify

eval: ## Run AI guardrail & transcript evaluation suite
	pnpm eval

format: ## Format repository with Prettier
	pnpm format

version: ## Print current version and git commit
	@printf 'pikapi %s (%s)\n' '$(VERSION)' '$(COMMIT)'

clean: ## Remove build outputs across all workspaces
	rm -rf apps/*/dist apps/web/.next packages/*/dist evals/dist
