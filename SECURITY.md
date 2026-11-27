# Security Policy

## Supported Versions

Security fixes are applied to the latest release on `master`.

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately via GitHub Security Advisories on this repository (or by emailing the repository maintainer directly). Include:

- Affected package/component (`apps/api`, `apps/web`, `apps/meet-bot`, `packages/*`, or container configuration)
- Reproduction steps or proof of concept
- Impact assessment and suggested remediation (if known)

We aim to acknowledge reports within 48 hours and provide a remediation timeline within 7 days.

## Security Model & Operator Responsibilities

Pikapi is designed as a **single-owner, self-hosted** meeting delegate. Production security depends on the following operator controls:

1. **Cryptographic secrets**: Generate unique, high-entropy values for `MASTER_ENCRYPTION_KEY` (32 bytes / 64 hex chars), `SESSION_SECRET` (>= 32 chars), `POSTGRES_PASSWORD`, `OWNER_PASSWORD`, and `NOVNC_PASSWORD`. Keep `.env` at mode `0600` and never commit it to version control.
2. **Transport & cookie security**: Terminate TLS in front of `apps/web` (for example via Tailscale Serve, Caddy, or Nginx) and set `COOKIE_SECURE=true` so `pikapi_session` and `pikapi_csrf` cookies are never sent over plain HTTP.
3. **Loopback-restricted control surfaces**:
   - The `api` port (`4000`) and `meet-bot` noVNC re-auth portal (`6080`) bind to `127.0.0.1` by default. Never expose port `6080` directly to the public internet; always access it over an SSH tunnel or private tailnet.
   - `GET /metrics` is restricted to loopback IPs unless `METRICS_TOKEN` (>= 16 chars) is configured as a Bearer token.
4. **Google Workspace scope hygiene**: Use an **Internal** Google Workspace OAuth consent screen and restrict Drive/Gmail ingestion via explicit allowlists in the Context Vault.
5. **Sensitive context firewall**: Mark confidential Context Vault documents as `RESTRICTED` so the live sensitivity firewall strips them before prompt assembly and blocks verbal disclosure on calls.
