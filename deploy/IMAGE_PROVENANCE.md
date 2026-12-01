# Image and version provenance

Recorded **1 Dec 2026** from `origin/main` of each `smallseedlabs` repo. This is an inventory, not a signed SBOM and not proof that GHCR contains these bits. No sibling repo publishes to GHCR (CI `push: false`), so **build the images on the VM or locally from these SHAs** (see `docs/DEPLOY_SINGLE_VM.md`) and tag with `VERSION`.

## Source SHAs to build

| Repo | `origin/main` SHA | Image(s) | Notes |
|------|-------------------|----------|-------|
| proba-hub | `e137bdb593a9b9d15e874d0161f89a7807922fc8` | `proba-hub` | migration 023; per-user workspace under `HUB_MULTI_TENANT` (#78) |
| proba-web | `5fc72f96b9d70ca81f07fa1bf296832f3d167a78` | `proba-web` | OAuth callback route `/marketing/<provider>/callback` |
| proba-memory | `9a4e1ddc19c4725c57a6eb19f39c9dea313b9101` | `proba-memory-api`, `-ingestor`, `-jobs`, `-migrate` | migration 0010; seed `2026-12-01.1` (#20) |
| proba-context | `3fb6183af9a96dc6b4c3964d4727c9bfa499767d` | `proba-context`, `proba-context-migrate` | |
| proba-llm-gateway | `2ec88dcfb62442d58198ab4421b4834515212a0d` | `proba-llm-gateway` | |
| ad-domain | `9a9f58d7b9ff4e1796651b483dfe8e1856c8638d` | `ad-domain` | migration 003 (spend tracking); `node dist/db/migrate-cli.js` |
| proba-llm | `1d3fbbf23180cb6015674718c68dda4e17542933` | `proba-llm` | |
| proba-audit | `b35d4561c16ccf448e96a8e28bc9c9850643aa62` | `proba-audit-*`, `proba-metrics-ingester`, `proba-rollup` | |
| proba-portal | `1256aed7bd65f868b66464a6c1ebc4eefb8d6016` | `proba-portal` | optional |
| proba-protocol | `5b3da1664664eedb245a2b47460c231750e7b467` | (library, vendored) | |
| proba (this repo) | see the merge commit of the PR that carries this file | deploy artifacts | |

`geo-domain` is not in the GitHub org and is not part of this deploy (local-only service).

If a SHA above is older than the current `origin/main`, rebuild from the newer SHA and update this table in the same change.

## Build tags (run in each repo checkout at the SHA above)

```bash
docker build -t "$REGISTRY/proba-hub:$VERSION" .
docker build -t "$REGISTRY/proba-web:$VERSION" .
docker build -t "$REGISTRY/proba-llm:$VERSION" .
docker build -t "$REGISTRY/proba-llm-gateway:$VERSION" .
docker build -t "$REGISTRY/proba-portal:$VERSION" .
docker build -t "$REGISTRY/ad-domain:$VERSION" .

# Multi-target repos
docker build --target context-api -t "$REGISTRY/proba-context:$VERSION" .
docker build --target migrate -t "$REGISTRY/proba-context-migrate:$VERSION" .
docker build --target migrate -t "$REGISTRY/proba-audit-migrate:$VERSION" .
docker build --target audit-consumer -t "$REGISTRY/proba-audit-consumer:$VERSION" .
docker build --target audit-api -t "$REGISTRY/proba-audit-api:$VERSION" .
docker build --target metrics-ingester -t "$REGISTRY/proba-metrics-ingester:$VERSION" .
docker build --target rollup -t "$REGISTRY/proba-rollup:$VERSION" .
docker build --target migrate -t "$REGISTRY/proba-memory-migrate:$VERSION" .
docker build --target memory-api -t "$REGISTRY/proba-memory-api:$VERSION" .
docker build --target memory-ingestor -t "$REGISTRY/proba-memory-ingestor:$VERSION" .
docker build --target memory-jobs -t "$REGISTRY/proba-memory-jobs:$VERSION" .
```

## Infrastructure images

| Image | Pin | Source |
|-------|-----|--------|
| `postgres:16-alpine` | `sha256:0cefaabd882e42bcb2a2f3dc56d3ce4770560ba62fd7f197f1a2e008fd5731ab` | stacks |
| `redis:7-alpine` | `sha256:bb186d083732f669da90be8b0f975a37812b15e913465bb14d845db72a4e3e08` | stacks |
| `clickhouse/clickhouse-server:24.12-alpine` | tag only | 10-data.yml |
| `pgvector/pgvector:pg16` | tag only | 40-memory.yml |
| `caddy:2.8-alpine` | tag only | `deploy/edge/compose.yml` |

## Integration status (current mains)

- Hub calls the gateway when `GATEWAY_URL` is set (real brain path Hub -> gateway -> llm -> ads); fail-closed if unreachable.
- Ads gets provider tokens from Hub's connection broker, authenticated with its own key (`ads-service.private.pem` / secret `ads_service_jwks`).
- Landing page URL is never defaulted. Do not use smallseedlabs.com as a fallback destination.
- Page creation and gVisor sandbox are not in these stacks.
