# Single-VM deploy runbook (cloud-agnostic)

Target: one Linux VM running Docker (single-node Swarm) with Caddy in front for automatic HTTPS at **https://proba.smallseedlabs.com**. Works the same on GCP Compute Engine, Hetzner Cloud, or any VM. Nothing here is run by an agent: every command is for the operator.

Last verified against the mains in [IMAGE_PROVENANCE.md](../deploy/IMAGE_PROVENANCE.md) (1 Dec 2026).

## 0. What runs where

```
Internet :80/:443 -> Caddy (deploy/edge, compose)
  proba host:  hub:3000 (/v1/*, /health, /ready); web:8080; static /privacy, /data-deletion
  portal host: portal:8080; audit-api via /api/*;
               gateway:3700 ONLY via /gateway-admin/v1/admin/learning/*
               (docs/GATEWAY_ADMIN_LEARNING.md — all other gateway routes stay private)
overlay network `proba-network` (swarm stacks, no published ports):
  data (postgres, redis, clickhouse, anchor-db) · app (hub, web, context) · audit · memory
  llm · gateway · ads (+ ads-postgres) · portal (optional)
Real brain path: hub -> gateway -> llm (model) / context / ads -> Meta & Reddit via hub's connection broker.
```

## 1. VM sizing and provider notes

Size for **16 GB RAM / 4+ vCPU / 80+ GB disk** (Postgres x4, ClickHouse, Redis, ~15 Node services). 8 GB is too tight. Ubuntu 24.04 LTS.

| | GCP (Compute Engine) | Hetzner Cloud |
|---|---|---|
| Machine | `e2-standard-4` (4 vCPU/16 GB), London `europe-west2` or Mumbai `asia-south1`; ~USD 126/mo on demand | `CX43` (8 vCPU/16 GB/160 GB), Falkenstein/Helsinki; about EUR 16.5/mo incl. IPv4, excl. VAT |
| Disk | 100 GB `pd-balanced` | included (local NVMe) |
| Static IP | reserve a **static external IP** (otherwise it changes on stop) | primary IPv4 is stable; keep it |
| Firewall | VPC firewall rule: allow tcp:80, tcp:443 from 0.0.0.0/0; tcp:22 from your IP only | Cloud Firewall: same three rules |
| Credits | New Free Trial billing account: USD 300 for 90 days, only if you were never a paying Google Cloud/Maps/Firebase customer and never took the trial. Upgrading to a paid billing account keeps unused credit until day 90 and ends the trial. If you neither upgrade nor spend it, the trial account is closed at 90 days or when the USD 300 is gone | none; pay as you go |
| India card | Card is verified with an RBI e-mandate and a temporary INR 2 or INR 50 hold (refunded). Automatic charges above INR 15,000 need your OTP, so keep an eye on bank SMS or pay manually if a bill is large | normal card/PayPal; some accounts get an ID check |

Both: enable automatic security updates, create a non-root sudo user, SSH keys only.

## 2. DNS (Cloudflare)

Create an **A record** `proba` -> VM public IPv4 with the cloud set to **DNS only (grey)** at least until Caddy has its certificate (then you may switch to proxied with SSL mode Full (strict)). Caddy obtains the certificate with the HTTP challenge, so ports 80 and 443 must be open and the record must resolve before you start it.

## 3. Prepare the VM

```bash
# Docker
curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker "$USER"   # re-login
docker swarm init --advertise-addr <VM_PRIVATE_IP>            # single node, manager
docker node update --label-add proba.keys=true --label-add proba.gateway=true --label-add proba.llm=true self

# Keys directory: private PEMs, chmod 600, uid 1001 (Hub/Gateway refuse looser modes)
sudo mkdir -p /etc/proba/keys && sudo chown 1001:1001 /etc/proba/keys && sudo chmod 700 /etc/proba/keys
```

Generate Ed25519/RSA key pairs (the repos' `scripts/generate-service-keypair` helpers produce the PEM plus a JWKS; use them) and put the **private** PEMs here, mode 0600, owner 1001:

| File in `/etc/proba/keys` | Public JWKS becomes secret |
|---|---|
| `hub-assertion.private.pem` | `hub_assertion_public_jwks` |
| `hub-gateway.private.pem` | `hub_service_jwks` |
| `context-service.private.pem` | source file `context_service_public_jwks` (also receives gateway-memory public JWK below); hub/audit mount the unversioned Docker secret, memory-api mounts a versioned `_vN` secret under the same target filename |
| `gateway-llm.private.pem` | (public JWKS goes to the llm stack config) |
| `gateway-memory.private.pem` | public JWK appended to source file `context_service_public_jwks` (kid `gateway-memory-1`) |
| `ads-service.private.pem` | `ads_service_jwks` |

`gateway_jwks` (used by Ads to verify the gateway) is the public JWKS of the key the gateway signs Ads calls with; follow the repos' key docs for the exact key.

### Gateway → memory-api service key (EdDSA)

Production gateway (proba-llm-gateway) signs memory-api calls with an Ed25519 service JWT (`iss=proba-context`, `aud=proba-memory`, `sub=context-reader`). memory-api verifies that JWT against `CONTEXT_SERVICE_PUBLIC_KEY_FILE` (`/run/secrets/context_service_public_jwks`). Do **not** set `MEMORY_API_TOKEN`.

Swarm secrets are immutable. After keygen updates `/etc/proba/secret-src/context_service_public_jwks`, create a **versioned** Docker secret (`context_service_public_jwks_vN`) from that same source file and point **memory-api only** at it (same mount target/filename). Hub and audit-api intentionally stay on the old `context_service_public_jwks` for rollback. Keygen alone is not enough — always follow it with this rotation.

Exact operator steps (idempotent; never prints private key material):

```bash
# 1) Ensure SECRETS_DIR holds the existing context JWKS (already used to create the docker secret).
export PROBA_KEYS_DIR=/etc/proba/keys
export SECRETS_DIR=/etc/proba/secret-src   # mode 700; contains context_service_public_jwks

# 2) Generate gateway-memory.private.pem (0600) if missing; append kid gateway-memory-1 to the JWKS.
node deploy/scripts/generate-gateway-memory-keypair.mjs \
  --keys-dir "$PROBA_KEYS_DIR" \
  --jwks "$SECRETS_DIR/context_service_public_jwks"
# Host paths written/updated:
#   /etc/proba/keys/gateway-memory.private.pem
#   /etc/proba/secret-src/context_service_public_jwks  (append-only for kid gateway-memory-1)

sudo chown 1001:1001 "$PROBA_KEYS_DIR/gateway-memory.private.pem"
sudo chmod 600 "$PROBA_KEYS_DIR/gateway-memory.private.pem"

# 3) Versioned secret rotation (required after keygen). Create _vN from the same source
#    file; do not rm the live secret while hub/audit still mount it.
#    Production memory-api uses external secret context_service_public_jwks_v2
#    (keys include bridge-key-1 and gateway-memory-1), mounted as target
#    context_service_public_jwks so CONTEXT_SERVICE_PUBLIC_KEY_FILE stays the same path.
#    Hub (20-app) and audit-api (30-audit) stay on context_service_public_jwks.
docker secret create context_service_public_jwks_v2 "$SECRETS_DIR/context_service_public_jwks"
# Keep context_service_public_jwks for hub/audit and rollback.
# Later rotations: create context_service_public_jwks_v3 (next N), update 40-memory.yml
# source to that name (same target), redeploy memory-api, keep the prior secret until cutover is stable.

# 4) Redeploy memory then gateway (both already on external overlay proba-network).
#    40-memory.yml: source context_service_public_jwks_v2 → target context_service_public_jwks.
#    70-gateway.yml sets MEMORY_API_URL=http://memory-api:3200, KEY_ID=gateway-memory-1,
#    and bind-mounts gateway-memory.private.pem — no MEMORY_API_TOKEN.
./deploy/scripts/rollout.sh --stacks memory,gateway   # dry-run; operator --apply on the VM
```

## 4. Build images (on the VM or a build machine)

Clone each repo at the SHA in [IMAGE_PROVENANCE.md](../deploy/IMAGE_PROVENANCE.md) and run the `docker build` lines there. Then:

```bash
export REGISTRY=local VERSION=2026-12-01      # or push to your own registry; any consistent tag
```

## 5. Secrets and environment

1. Copy `deploy/operator.example.env` to an **untracked** `operator.env` (mode 600) and fill the blanks (Firebase ids, `HUB_ALLOWED_EMAILS`, `HUB_OPERATOR_EMAILS`, spend backstops, LLM/embedder settings). `ADS_*` spend backstops have no defaults: Ads refuses to start without them.
2. Create Docker secrets from files in a mode-700 directory (names in `deploy/scripts/create-secrets.example.sh`; run it dry first). Values you must provide yourself: Postgres/Redis/ClickHouse passwords (URL-safe hex), `jwt_secret`, `hub-connections.key` (32 random bytes hex, bind-mounted from `/etc/proba/keys` mode 0600 uid 1001, NOT a Docker secret: the hub refuses a 0444 secret file; it encrypts stored platform tokens), `hub_meta_client_id`, `hub_meta_client_secret` (from the Meta app), `llm_api_key`, `ads_database_url`, `redis_url`, the JWKS files (including source file `context_service_public_jwks` after the gateway-memory append step above). Also create versioned `context_service_public_jwks_v2` from that same source file for memory-api; keep the unversioned secret for hub/audit and rollback.
3. `set -a; . ./operator.env; set +a`

Never paste secret values into chat, tickets or git. **Reset the Meta app secret that was exposed earlier** and use the new one here.

## 6. Deploy order

```bash
./deploy/scripts/validate.sh                       # static checks
./deploy/scripts/rollout.sh --stacks data,app,audit,memory,llm,gateway,ads   # prints commands (dry run)
```

Apply on the VM (operator): `docker stack deploy -c deploy/stacks/<file> proba-<alias>` in the order data -> app -> audit -> memory -> llm -> gateway -> ads -> portal (`50-portal.yml`, served at https://portal.smallseedlabs.com; needs its own DNS A record and a Firebase Authorized domain; only `AUDIT_API_ALLOWED_EMAILS` may sign in). Wait for each `*-migrate` job to finish (`docker service ls`, `docker service logs proba-app_hub-migrate`). Then start the edge:

```bash
export PROBA_DOMAIN=proba.smallseedlabs.com ACME_EMAIL=<your email>
docker compose -f deploy/edge/compose.yml up -d
```

## 7. Migrations (backup first)

Migration jobs run automatically with their stack (`hub-migrate`, `memory-migrate`, `audit-migrate`, `context-migrate`; Ads applies its own migrations at boot, check `ads.schema_migrations`). They are forward-only SQL; **take a backup before every deploy that includes a new migration**:

```bash
./deploy/scripts/backup.sh --filter label=proba.backup.role=postgres --output /var/backups/proba/$(date +%Y%m%d-%H%M)
```

Migrations in this release:

| Service | Migration | What it does | Watch for |
|---|---|---|---|
| proba-hub | `023_paid_actions_drop_goal_fk` | drops FK so `paid_actions` can be written for pre-allocated goal ids | orphan `paid_actions` rows are possible by design |
| proba-memory | `0010_platform_knowledge` | `platform_knowledge` table (sourced, dated platform facts) | memory-api upserts the seed (`2026-12-01.1`) on boot |
| ad-domain | `003_spend_tracking` | spend tracking tables used by the caps | applied by the `ads` container at start |

Restore path: `docs/BACKUP_RESTORE.md`. Rollback of an image: `deploy/scripts/rollback.sh`.

## 8. Smoke checklist (read-only first, no spend)

1. `BASE_URL=https://proba.smallseedlabs.com ./deploy/scripts/smoke.sh` (GET only: HTTPS, UI, callback route, hub health/ready, privacy/data-deletion pages, `/v1/internal` and `/dev` not public).
2. `docker service ls` shows every service `1/1` (web `2/2`), no restart loops.
3. Hub logs: gateway enabled, context bridge on, multi-tenant on. Gateway `/ready` and Ads `/health` green (`readiness-check.sh` from the VM).
4. Sign in with an allow-listed email via the UI. A non-listed email must be refused.
5. Marketing -> Connect Meta: Facebook consent opens, returns to `/marketing/meta/callback`, ad account listed. Then Connect Reddit if configured.
6. Create a tiny test goal with a small total budget. Approve. Confirm the campaign is created **PAUSED**, the minimums shown come from the platform API (Reddit may show a provisional note), and Ads spend/caps show in the audit trail.
7. Only after you review it: activate that one campaign and pause/cap-check it immediately. Do not leave it running unattended.

## 9. Meta app cutover (do in the Meta developer console)

1. App Settings -> Basic: **Privacy Policy URL** `https://proba.smallseedlabs.com/privacy`, **User data deletion** instructions URL `https://proba.smallseedlabs.com/data-deletion`. These pages ship as drafts in `deploy/edge/site/`; replace the bracketed contact details first.
2. Facebook Login -> Settings -> **Valid OAuth Redirect URIs**: `https://proba.smallseedlabs.com/marketing/meta/callback` (must equal `HUB_META_REDIRECT_URI` exactly; Hub derives it from `PUBLIC_HUB_URL`).
3. App Domains: `proba.smallseedlabs.com`.
4. Switch the app from Development to **Live**. Without Live mode other users hit subcode 1885183; for your own testing, add yourself as app admin/tester.
Reddit developer app (if Reddit is enabled): redirect URI `https://proba.smallseedlabs.com/marketing/reddit/callback` (must equal `HUB_REDDIT_REDIRECT_URI` exactly).

5. Advanced access to `ads_management` / `ads_read` may need Meta App Review. Until approved, only app roles can authorize.

## 10. Known limits of this deploy

- Single VM, single node: no HA. Back up the Postgres volumes and keep an off-VM copy.
- Under `HUB_MULTI_TENANT=true` the goal reservation, context bridge, brain and connection workspaces are per user. Creative assets, audit workspace and some read routes are still one shared workspace (scoped by `user_id`). Treat the first production use as owner-only (enforced by `HUB_ALLOWED_EMAILS`).
- `gateway` research fetch (`GATEWAY_RESEARCH_HTTP_FETCH`) is **on** by default in `70-gateway.yml`. Drafts and campaigns require accepted source-backed research of the user's landing URL; with it off, `research.gather` fails closed and one-click goals stall before the draft card. The fetch is SSRF-guarded (public http(s) only, no redirects, no credentials, size/time caps). Set it to `false` in operator.env only to opt out deliberately.
- Images are built by hand; there is no registry pipeline yet.
