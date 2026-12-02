# Testing the whole platform locally

One command brings up the Hub, the web app, the audit pipeline, the audit API and the metrics pipeline (with **stub** ad-platform data) on your machine.
Optional profiles add Proba Insights (`--portal`), the memory service (`--memory`) and the context bridge (`--context`).
Another one checks that what runs matches the design. Everything lives in [`local/`](../local); nothing in it is needed in production.

```bash
cd local
./up.sh        # build from your sibling checkouts' main branches and start everything (a cold first build takes several minutes, later runs seconds)
./seed.sh      # drive the Hub like the web app does: goals, approvals, kill switch, denied calls...
./verify.sh    # ~1 min of PASS/FAIL checks against the design
./down.sh      # stop (data kept)   |   ./reset.sh --yes   # stop and delete all local data
```

## Prerequisites

| Need | Notes |
|------|-------|
| Docker with Compose v2 | Docker Desktop or Colima; about 4 GB RAM for the containers |
| `curl`, `jq`, `git`, `openssl` | standard on macOS (`brew install jq` if missing) |
| bash 3.2+ | the macOS system bash is fine |
| Sibling checkouts | `proba-hub`, `proba-web`, `proba-audit` next to this repo (`~/Projects/proba/{proba-hub,...}`). Override with `PROBA_*_DIR` in `local/.env` |

`up.sh` builds from a snapshot of `origin/main` of each checkout (`git archive` into `local/.src/`), so whatever branch or uncommitted work you have in those
checkouts never leaks in, and it never touches them. To test a branch instead: `PROBA_REF=origin/some-branch ./up.sh`, or `PROBA_SRC=worktree ./up.sh` to build the
working trees as they are on disk. Run `git fetch` in a checkout first if you want its latest main.

No secrets are stored in the repository. On the first run `up.sh` creates `local/.env` (gitignored, mode 600) and fills `JWT_SECRET`, the database passwords
and the audit API's local token with random values that only exist on your machine.

## URLs and ports

All ports are bound to `127.0.0.1`. They are deliberately unusual so they do not clash with other projects. Change any of them in `local/.env`.

| Service | URL | Notes |
|---------|-----|-------|
| Web | http://localhost:5180 | sign-in needs the Firebase settings below |
| Hub API | http://localhost:3300 | `/health`; `POST /v1/commands`, `GET /v1/events`; `POST /dev/login` (development only) |
| Audit API | http://localhost:3400 | `/health`, `/ready`, `/v1/...` (read-only). Bearer token: `AUDIT_API_LOCAL_TOKEN` in `local/.env` |
| audit-consumer / metrics-ingester / rollup | :3401 / :3402 / :3403 | `/health` |
| ClickHouse (HTTP) | http://localhost:58125 | admin user `proba`, password in `local/.env` (the services use their own least-privilege users, see "Security of the local stack"); `./sql.sh "..."` is the easy way |
| Postgres (Hub) | localhost:55433 | db `proba_hub`, user `proba` |
| Redis | localhost:56380 | one Redis for the Hub's pub/sub and the audit stream; AOF on; ACL user `proba` with `REDIS_PASSWORD` from `local/.env` (no anonymous access) |
| Portal (profile `portal`) | http://localhost:3410 | see "Portal profile" |
| Memory API (profile `memory`) | http://localhost:3420 | `/health`, `/ready`, `/v1/...` (read-only). Bearer token: `MEMORY_API_LOCAL_TOKEN` in `local/.env`; see "Memory profile" |
| memory-ingestor / memory-jobs (profile `memory`) | :3421 / :3422 | `/health` |
| Postgres with pgvector (profile `memory`) | localhost:55434 | db `proba_memory`, user `proba`, password `MEMORY_POSTGRES_PASSWORD` in `local/.env` |
| Context API (profile `context`) | http://localhost:3500 | `/health`, `/ready`, `/v1/context/...`; see "Context bridge" |
| Postgres (profile `context`) | localhost:55435 | db `proba_context`, user `proba`, password `CONTEXT_POSTGRES_PASSWORD` in `local/.env` |
| Gateway (profile `agents`) | http://localhost:3700 | `/health`; proba-llm-gateway, the Hub calls it at `http://gateway:3700`; see "Agents profile" |
| Ads (profile `agents`) | http://localhost:3800 | `/health`; ad-domain, Reddit adapter off by default |
| Postgres (profile `agents`) | localhost:55437 | db `ad_domain`, user `proba`, password `ADS_POSTGRES_PASSWORD` in `local/.env` |
| LLM (profile `llm`) | http://localhost:3600 | `/health`; proba-llm, the only service that calls a paid model; only with `--llm` |

The compose project is `proba-local` and every container is called `proba-local-*`, so it runs next to other stacks (for example a `proba-audit-*` development
stack). Data is in the named volumes `proba-local_*_data`.

## Security of the local stack

Local does not mean open. CI (`scripts/check-compose-security.mjs`) enforces all of this on `local/docker-compose.yml`:

* **Loopback only**: every published port is `127.0.0.1:...`. Nothing is reachable from another machine. To share it, use a reverse proxy with TLS; do not widen a bind.
* **No default passwords**: every secret in the compose file is `${NAME:?run ./up.sh ...}`. `./up.sh` writes `local/.env` (mode 600, gitignored) with random hex values on first run
  and fills in any secret added later; it never overwrites a value. A `local/.env` from before this change gets the new secrets on the next `./up.sh`.
* **Redis has a password**: `REDIS_USER` (default `proba`) and `REDIS_PASSWORD`. The `default` user is off, and the ACL user cannot run `@dangerous` commands (`FLUSHALL`, `KEYS`, `CONFIG`, ...).
  Services get `REDIS_URL=redis://proba:<password>@redis:6379` (`rediss://` for a TLS Redis elsewhere). From the host use `./sql.sh`-style helpers, or
  `docker compose -p proba-local --env-file .env -f docker-compose.yml exec -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli --user proba ping`.
* **ClickHouse roles** (needs proba-audit with the P0 safety change, [proba-audit#25](https://github.com/smallseedlabs/proba-audit/pull/25); `PROBA_SRC=worktree` with that branch checked out until it is merged):
  `CLICKHOUSE_CONSUMER_PASSWORD`, `CLICKHOUSE_API_PASSWORD` and `CLICKHOUSE_MIGRATOR_PASSWORD` are generated. Only `audit-migrate` knows the admin password; it creates the users.
  `audit-consumer`, `metrics-ingester` and `rollup` connect as `proba_consumer` (INSERT + SELECT, no UPDATE/DELETE/DDL), `audit-api` as `proba_api` (SELECT only). `verify.sh` reads the chain as `proba_api`;
  `tamper-demo.sh` uses the admin for its throwaway database only.
* **Durable anchors and leases**: `ANCHOR_STORE=postgres` (signed chain heads in the Hub's Postgres, `ANCHOR_HMAC_KEY` generated) and `LEASE_STORE=redis`; the portal's Memory screens point at `PORTAL_MEMORY_URL`.
* **Stream retention**: `AUDIT_STREAM_MAX_AGE_HOURS` (default `72`, in `local/.env`): acknowledged messages of `proba.audit.events` older than this are trimmed by the audit-consumer; unacknowledged ones are never removed.
  This is read by proba-audit with the P0 safety change; earlier versions ignore it.

## The scripts

| Script | What it does |
|--------|--------------|
| `up.sh [--portal] [--memory] [--context] [--no-build] [--no-wait]` | checks the ports, snapshots the sources, builds, **applies the ClickHouse migrations** (including 0008, the table for raw text), starts, waits until everything is healthy |
| `verify-context.sh [--self-test\|--quick\|--show-packets\|--step N\|--keep\|--trace ID]` | context bridge conversation rating (needs `--context`; see "Context bridge") |
| `status.sh [--quiet]` | one line per service (container health plus its HTTP `/health`); non-zero exit when anything is down |
| `seed.sh` | ~40 commands through `POST /v1/commands` (exactly what the web app sends): see below |
| `verify.sh [--quick] [--trace ID]` | the automated checks; `--quick` skips the slow ones; `--trace` prints one trace's spans |
| `sql.sh "SELECT ..."` | run SQL in ClickHouse and print a table |
| `tamper-demo.sh` | the hash-chain tamper demonstration in a throwaway database |
| `down.sh` | stop and remove the containers; volumes are kept |
| `reset.sh [--yes] [--env] [--images]` | stop and delete the volumes and snapshots; `--env` also deletes `local/.env`; `--images` the built images |

`seed.sh` signs in through the Hub's development login (`POST /dev/login`, only registered when the Hub does not run in production), as a fresh user
`seed-<timestamp>@proba.local`, then runs three goal journeys (approve the plan and an action, decline an action, reject the plan), messages, an explanation,
pause / resume / **kill**, and the unhappy paths: a foreign thread, an invalid payload, a duplicate `clientMsgId`, an SSE connect and disconnect, a call without a token
and a second session that signs out. It also sends messages with **raw text**, one of them with a password that gets masked (see "Raw text of events"). It prints a table of the audit actions it produced and of the raw texts stored, and writes the traceIds to `local/.state/seed-traces.tsv`.

## What to look at

* **Services**: `./status.sh`.
* **A trace**: `./verify.sh --trace <traceId>` (take one from `local/.state/seed-traces.tsv`). Or in the API:
  `set -a; . local/.env; set +a; curl -s -H "authorization: Bearer $AUDIT_API_LOCAL_TOKEN" http://localhost:3400/v1/traces/<traceId> | jq`.
* **Everything the Hub audited**: `./sql.sh "SELECT toString(category) c, action, count() n FROM audit_events WHERE service='hub' GROUP BY c, action ORDER BY c, action"`.
* **Metrics**: `./sql.sh "SELECT platform, account_id, timezone, bucket_date, clicks, spend, currency FROM metric_rollups_daily FINAL ORDER BY bucket_date DESC LIMIT 12"`.
* **Logs**: `docker compose -p proba-local --env-file .env -f docker-compose.yml logs -f hub audit-consumer metrics-ingester` (from `local/`).

## Expectation checklist: each design promise and how to see it

`./verify.sh` automates the ones marked **auto**. Each PASS line names what it proved.

| # | Design promise | How to observe | |
|---|----------------|----------------|--|
| 1 | **One traceId end to end.** The root trace id is the web command's `clientMsgId`; every span has a parent pointer. | `verify.sh` step 2 posts `create_goal`, then asserts one root `command.received`, no orphan parents, one service, the `X-Trace-Id` header equal to the `clientMsgId`, and the same tree through `GET /v1/traces/{id}` on the audit API (step 3). By hand: `./verify.sh --trace <id>`. | auto |
| 2 | **Specific action names, never the generic or alias ones** (protocol 0.3.1 catalog). | step 5 reads `AUDIT_ACTION_INFO` from the Hub image and checks stored actions and their categories. The Hub line passes. See "Known results" for the audit API. | auto |
| 3 | **Append-only audit.** Single writer (the consumer), the API is read-only, rows are never updated by the services. | There is no write route in the audit API (`POST` answers 404), the consumer is the only writer. **Caveat**: the ClickHouse user can `ALTER ... UPDATE/DELETE` (see "Known results"), so append-only is by construction and by detection (promise 4), not enforced by database privileges. | by hand |
| 4 | **Hash chain with tamper detection.** Each event carries `prev_hash` and `hash` per workspace. | step 4 runs proba-audit's own `verifyChain` on the live chain, and `GET /v1/chain/verify` (admin) in step 3. `./tamper-demo.sh` (also step 9) copies 300 events into the throwaway database `proba_audit_tamper`, shows an intact verification, edits one event (-> `hash_mismatch`), deletes one (-> `broken_link`), then drops the database. The real chain is never touched. | auto |
| 5 | **No sensitive data in the trail.** Message text, emails and tokens are never in the audit events (only a digest of the raw text is, so the chain can cover it). | step 6 searches every stored text field of `audit_events` for email shapes, bearer tokens, JWTs, the canary and password text `seed.sh` sent and this run's session token. | auto |
| 5b | **Raw text is separate, masked, admin-only and covered by the chain** (protocol 0.3.3; on locally by default). | step 12: a message with an email and a password goes through the Hub; the text is in `audit_event_content` with the password masked and the email kept; an admin reads it, a viewer gets 403 and never sees text or digest; the digest recomputed here equals the one in the chain; the content reads are audited; the chain verifies. See "Raw text of events". | auto |
| 6 | **Nothing is lost.** At-least-once delivery with idempotent storage; failures go to a dead-letter stream. | step 7: the DLQ and the quarantine table are empty. step 8 stops the consumer, sends commands, shows 0 stored, restarts it, and counts the same number stored exactly once with an intact chain. | auto |
| 7 | **Metrics restatements.** Ad platforms revise numbers after the fact; the newest revision wins and totals follow. | step 10 takes the rollup totals of two closed hours, waits for the stub to restate them (every minute locally), and asserts the totals changed and equal the sum of the latest observation revisions. By hand: `./sql.sh "SELECT revision, count() FROM metric_observations GROUP BY revision ORDER BY revision LIMIT 10"` and `metrics.restated` events. | auto |
| 8 | **Days are per-account timezone days.** A daily bucket is the account's local day, DST included. | step 10: three accounts per platform in London, New York and Sydney; `bucket_date = toDate(bucket_start, timezone)`; a Sydney day starts at 13:00 UTC (11:00 offset), New York at 04:00, London at 23:00 UTC in British summer time and 00:00 after the clocks change. Money stays per currency (GBP, USD, AUD, never added up). | auto |
| 9 | **Swap a connector by configuration.** | The ingester runs `PLATFORM_CONNECTORS=meta:stub,google:stub` with `ALLOW_STUB_CONNECTOR=true` (the stub is refused unless allowed). Step 11 starts a throwaway ingester with `meta:not-a-library` and shows it refuses to start and lists the available adapters. A real connector later is a new adapter and a changed value here. | auto |
| 10 | **Swap an interface by configuration.** | Step 11 starts a throwaway ingester with `EVENT_BUS=memory AUDIT_STORE=memory METRICS_STORE=memory CHECKPOINT_STORE=memory QUARANTINE_STORE=memory`: same code, in-memory adapters. To run the real services that way, set the variables in `x-audit-env` in `docker-compose.yml`. | auto |
| 11 | **Read API enforces who sees what.** Workspace comes from configuration, roles are viewer and admin, reads are audited. | step 3: no token is 401, a `workspaceId` parameter is 400, the local token is admin of `seedbed`, and the API's own reads appear as `audit.*` / `analytics.*` events. | auto |
| 12 | **Hub safety paths are audited.** Denials, kill switch, sign-out. | `seed.sh` then `./sql.sh "SELECT action, outcome, count() FROM audit_events WHERE service='hub' AND (outcome != 'success' OR action LIKE 'control.%' OR action LIKE 'auth.%') GROUP BY action, outcome"`. | by hand |

### Known results

`verify.sh` reports these honestly; they are findings about the code under test, not about the local setup:

* **Step 5 "other services store generic/alias actions"**: earlier audit-api builds wrote `data_access.read` (a *generic* catalog name). Since protocol 0.3.2 the catalog has
  `audit.searched`, `audit.event_viewed`, `audit.trace_viewed`, `audit.integrity_checked`, `analytics.queried`, `analytics.compared`, and audit-api uses them. If this step still
  fails, the audit images were built from a version older than that change: rebuild them (`PROBA_REF` / `AUDIT_SRC`) and `reset.sh`, since old events stay in ClickHouse.
* **ClickHouse privileges**: the `proba` user created by the images can `ALTER TABLE audit_events UPDATE/DELETE` (the tamper demo uses exactly that on a copy). In production the
  consumer's user should have `INSERT` and `SELECT` only, and the API's `SELECT` only.

## Signing in

* **Scripts (`seed.sh`, `verify.sh`)** need no Firebase: they use the Hub's development login. If you set `DEV_LOGIN_ENABLED=false` in `local/.env`, put a Hub session token in `HUB_SESSION_TOKEN`
  (the token the Hub returns from `POST /v1/auth/session` after a Firebase sign-in; it is in the web app's network tab and local storage). Never commit it.
* **Audit API**: the default is the `static` token verifier (local automated use only, refused in production): `Authorization: Bearer $AUDIT_API_LOCAL_TOKEN`, an admin
  `local-admin@proba.local`; `AUDIT_API_LOCAL_VIEWER_TOKEN` is a second static identity, a viewer `local-viewer@proba.local`, so scripts can prove what viewers do not get. To use real Firebase ID tokens set `AUDIT_API_TOKEN_VERIFIER=firebase`, `FIREBASE_PROJECT_ID` and `AUDIT_API_ADMIN_EMAILS` / `AUDIT_API_ALLOWED_EMAILS`; the audit-api checks
  in `verify.sh` are then skipped because they cannot get a token by themselves.
* **The web app with your real Firebase project**: copy the public web config (Firebase console > Project settings > Your apps) into `local/.env` as `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`,
  `FIREBASE_APP_ID`, optionally `AUTH_ALLOWED_EMAIL_DOMAINS=yourdomain.com`, then `./up.sh` again (the web container reads them at start; the Hub verifies tokens against the same project).
  In the Firebase console, add `localhost` under Authentication > Settings > Authorized domains. These are public identifiers, but keep them out of git anyway.
  Then open http://localhost:5180, sign in, and send a goal; its trace appears in ClickHouse within seconds: `./sql.sh "SELECT service, action FROM audit_events WHERE user_id != '' ORDER BY occurred_at DESC LIMIT 20"`.

## Portal profile

`./up.sh --portal` also builds and starts **Proba Insights** (`proba-portal`: Audit Explorer, Trace View, Integrity, Analytics) and serves it on http://localhost:3410
(`PORTAL_HOST_PORT`). It is a read-only client of the audit API, which already allows its origin through `AUDIT_API_CORS_ORIGINS`.

The portal signs in with **Firebase** and sends the ID token to the audit API, so it needs the same two things as the "web app with your real Firebase project" above:

1. The Firebase web config in `local/.env` (`FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_APP_ID`, shared with the web app). Without them the portal opens
   and says that sign-in has not been set up. Add `localhost` to the Firebase authorized domains.
2. The audit API on Firebase tokens: `AUDIT_API_TOKEN_VERIFIER=firebase` and your email in `AUDIT_API_ADMIN_EMAILS` (administrator: sees Integrity) or `AUDIT_API_ALLOWED_EMAILS`
   (read access). The static local token is for scripts only and cannot sign anyone in to a browser. `up.sh --portal` warns if either is missing.

`PORTAL_MEMORY_URL` (optional) turns on the Memory entry in the portal's navigation; leave it empty for no entry. `PORTAL_LOG_LEVEL` sets its browser log level.

The Portal **Guardrails** screen calls the gateway at `GET/PUT http://127.0.0.1:3700/v1/admin/guardrails` with the signed-in Firebase ID token. The gateway service must have `FIREBASE_PROJECT_ID` and `GATEWAY_ADMIN_EMAILS` (compose falls back to `AUDIT_API_ADMIN_EMAILS`) and must allow the Portal origin in `GATEWAY_CORS_ORIGINS` (local default `http://127.0.0.1:3410,http://localhost:3410`). If `FIREBASE_PROJECT_ID` is empty the endpoint returns `503 admin_unconfigured` and the screen fails. These values come from `local/.env`; do not put them in git. After changing them, recreate the gateway container or, in native debug, restart gateway so it reloads env (`node local/debug/debug.mjs down gateway && node local/debug/debug.mjs up gateway`). Native debug also fills any missing keys from `local/.env`, and `restore-to-main.sh` keeps `local/debug/overrides/gateway.env` if you have one.

After `./seed.sh` there is audit history and analytics data to look at. `./status.sh` reports the portal's health when its container exists.

By default the portal is built from a snapshot of `origin/main` of your `proba-portal` checkout. To try an unmerged branch use `PROBA_SRC=worktree ./up.sh --portal`, or `PROBA_REF=origin/<branch> ./up.sh --portal` (repositories without that branch fall back to `main`).
The portal's **Raw text** panel (administrators only) is described in "Raw text of events" below, with the step-by-step sign-in.

## Memory profile

`./up.sh --memory` also builds and starts the **memory service** (`proba-memory`) next to the platform. It can be combined with the portal: `./up.sh --portal --memory`.

| Container | Role | Host port |
|-----------|------|-----------|
| `memory-postgres` | the memory service's own database (`pgvector/pgvector:pg16`; the Hub's Postgres has no pgvector) | 55434 |
| `memory-migrate` | one-shot: applies the SQL migrations, idempotent | none |
| `memory-ingestor` | reads the audit stream `proba.audit.events` from the stack's Redis and stores what it learns as redacted memories | 3421 |
| `memory-api` | read-only HTTP API: `/v1/session`, `/v1/memories`, `/v1/memories/search`, `/v1/profiles` | 3420 |
| `memory-jobs` | background lifecycle jobs (`MEMORY_JOBS_ENABLED`, default `decay`) | 3422 |

* **Source**: built from a snapshot of `origin/main` of your `proba-memory` checkout (`PROBA_MEMORY_DIR`, default `../../proba-memory`), like the other repositories.
* **Data flow**: the Hub writes audit events, the Redis stream carries them, `memory-ingestor` consumes them. Run `./seed.sh` and memories appear within seconds. **Memory learns conversation text only when `AUDIT_CONTENT_ENABLED=true`**
  (the local default): events then carry the masked raw text. Without it there is little to learn. Production should set the flag explicitly (Hub default is off).
* **No external provider is needed locally**: embeddings and extraction are deterministic (`MEMORY_EMBEDDER=hash`, `MEMORY_LLM_PROVIDER=scripted`), good enough to exercise the flows, not for
  judging quality. For real ones set `MEMORY_EMBEDDER=openai-compatible` (with `MEMORY_EMBEDDER_BASE_URL`, `MEMORY_EMBEDDER_MODEL`, `MEMORY_EMBEDDER_API_KEY`) and `MEMORY_LLM_PROVIDER=deepseek`
  (with `MEMORY_LLM_API_KEY`) in `local/.env`. Keep keys there; never commit them.
* **Sign-in**: like the audit API, the default is the `static` token verifier (local automated use only, refused in production). `MEMORY_API_LOCAL_TOKEN` is an administrator
  (`local-admin@proba.local`), `MEMORY_API_LOCAL_VIEWER_TOKEN` a viewer (`local-viewer@proba.local`); both are generated into `local/.env` by `up.sh`. For Firebase ID tokens
  (for example from the portal) set `MEMORY_API_TOKEN_VERIFIER=firebase`, `FIREBASE_PROJECT_ID` and your email in `MEMORY_API_ADMIN_EMAILS` / `MEMORY_API_ALLOWED_EMAILS`.
  The portal's origin is already allowed through `MEMORY_API_CORS_ORIGINS`. The workspace is fixed by the deployment (`seedbed`), never taken from a request.

```bash
set -a; . .env; set +a                                   # from local/
curl -s http://localhost:3420/ready
curl -s -H "authorization: Bearer $MEMORY_API_LOCAL_TOKEN" http://localhost:3420/v1/session | jq
curl -s -H "authorization: Bearer $MEMORY_API_LOCAL_TOKEN" http://localhost:3420/v1/memories | jq '.items | length'
curl -s -H "authorization: Bearer $MEMORY_API_LOCAL_TOKEN" -H 'content-type: application/json' \
     -d '{"query":"what does the user want to do","limit":3}' http://localhost:3420/v1/memories/search | jq
```

`./status.sh` reports the memory containers when they exist. `./down.sh` stops them and `./reset.sh --yes` also deletes the `memory_postgres_data` volume.
`PORTAL_MEMORY_URL` (see "Portal profile") can point at `http://localhost:3420` once the portal's memory screens read from this API.

## Context bridge

`./up.sh --context` also builds and starts the **context bridge** (`proba-context`) on port **3500** (bound to `127.0.0.1`). Combine with memory (and optionally the portal):

```bash
./up.sh --portal --memory --context
# While Phase 6 is on a feature branch, build from the worktree:
PROBA_SRC=worktree ./up.sh --portal --memory --context
```

| Container | Role | Host port |
|-----------|------|-----------|
| `context-postgres` | packet manifests only (`context_packets`; never item text) | 55435 |
| `context-migrate` | one-shot SQL migrations | none |
| `context-api` | `POST /v1/context/build`, needs, packets, `/ready`, `/metrics` | 3500 |

* **Keys**: `up.sh --context` generates Ed25519 pairs under `local/keys/` (gitignored) and writes container paths into `local/.env` (`HUB_ASSERTION_*`, `CONTEXT_SERVICE_*`). The Hub gets `CONTEXT_BRIDGE_URL=http://context-api:3500`; audit-api and memory-api enable the `context-reader` role against the same public JWKS. Never commit keys; production must use vault/`*_FILE` mounts (the bridge runs as `NODE_ENV=development` in this stack so local keys are accepted).
* **Status**: `./status.sh` reports context-postgres, context-migrate and context-api when they exist.
* **Rating script**: `./verify-context.sh` plays a multi-turn conversation, builds context for each step, scores checks out of 100 (PASS ≥ 90 with group B all passing), writes `local/.reports/context-verify-<timestamp>.json`, and exits non-zero on FAIL. Prerequisites: stack up with `--context` (preferably `--memory`), `AUDIT_API_TOKEN_VERIFIER=static`, `MEMORY_API_TOKEN_VERIFIER=static`, `DEV_LOGIN_ENABLED=true`. It refuses non-`127.0.0.1` URLs.
  * `./verify-context.sh --self-test` — no stack; proves scoring fails on leak / over-budget / missing-gap fixtures.
  * `./verify-context.sh --show-packets` — readable packet summaries (no foreign canaries).
  * `./verify-context.sh --quick` / `--step N` / `--keep` / `--trace ID`.
* **Caching**: edit the bridge config `sources.memory.cache.enabled: true` and `ttlSeconds: 30` (in the proba-context checkout used to build the image), rebuild/restart context-api, re-run a build and read `/metrics` (`context_cache_hits_total`).
* **Manifests**: admin `GET /v1/context/packets?goalId=` (Firebase allow-list when configured); each successful build stores the manifest in Postgres.

## Agents profile (analytics and action bot)

`./up.sh --agents` (implies `--context`) also builds and starts **proba-llm-gateway** (`gateway`, 3700) and **ad-domain** (`ads`, 3800, own
Postgres on 55437) from `origin/main` snapshots, and points the Hub at the gateway (`GATEWAY_URL=http://gateway:3700`, for that run only).

```bash
./up.sh --portal --memory --context --agents
```

* **Safe by default.** `REDDIT_ADS_ENABLED=false` (ads answers `provider_unconfigured`, nothing reaches Reddit), `RESEARCH_HTTP_FETCH=false`,
  `ADS_RESEARCH_ACCEPTANCE_MODE=closed` (local only; production defaults to `gateway_attested`), `ANALYTICS_SCHEDULE_ENABLED=false`. No model is reachable: proba-llm is a separate `llm` profile
  that `--agents` never starts, so every gateway model call fails closed.
* **Keys.** `up.sh` generates two more Ed25519 pairs under `local/keys/` once: `hub-gateway-service` (Hub -> gateway, kid `hub-gw-1`) and
  `gateway-llm` (kid `gateway-llm-1`). The gateway signs **both** its proba-llm tokens and its ads tokens with `gateway-llm` (audiences
  `proba-llm` and `proba-ads`); llm and ads verify with the same public JWKS.
* **Production guards apply.** gateway, ads and llm run `NODE_ENV=production`: Redis audit publisher, host allow-lists, no test fakes.
* **Live model (`--llm`, PAID).** Put the DeepSeek key in `local/keys/llm_api_key` (one line, `chmod 600`) and set the
  `PRICE_*_USD_PER_MILLION` values in `local/.env` so the gateway cost cap (`GATEWAY_MAX_COST_USD`) can be enforced. Then `./up.sh ... --llm`.
  The cap is checked before every model call: proba-llm serves the prices on `/v1/pricing`, and the gateway bounds the next call by
  `GATEWAY_MAX_TOTAL_TOKENS` (default 400000 per run). If either is missing, runs are refused with `preflight_blocked` and the reason
  is shown in the thread, logged by the gateway ("run blocked by preflight") and audited as `policy.denied`.
* **Live Reddit (SPENDS MONEY).** Connect Reddit in the web **Marketing** section first (below). Then, in `local/.env`:
  `REDDIT_ADS_ENABLED=true`, `REDDIT_TOKEN_SOURCE=broker` (default), `REDDIT_CONVERSION_PIXEL_ID`,
  `ADS_RESEARCH_ACCEPTANCE_MODE=gateway_attested`, and a spend cap (`ADS_MAX_DAILY_BUDGET` + `ADS_MAX_DAILY_BUDGET_CURRENCY`); and a funded
  Reddit ad account. Ads maps the connected account (`ads.provider_accounts`) itself before each action. Note: ad-domain creates Reddit
  campaigns, ad groups and ads as `ACTIVE`, so an approved create can start spending at once. Debugging fallback without the Marketing
  login: `REDDIT_TOKEN_SOURCE=file` with `REDDIT_AD_ACCOUNT_ID` and `REDDIT_ACCESS_TOKEN_FILE=/run/proba/keys/<file>`.
* **Reddit metrics sync (read-only).** With `REDDIT_ADS_ENABLED=true`, ads also runs a scheduled report sync
  (`ADS_METRICS_SYNC_ENABLED` follows it unless set; set `false` to turn it off). First run 60 s after ads starts, then every
  `ADS_METRICS_SYNC_INTERVAL_SECONDS` (local default 900). Each run reads day reports from UTC midnight two days ago
  (`ADS_METRICS_SYNC_LOOKBACK_DAYS`) to the current hour for every mapped `active`/`paused` Reddit campaign, with a system-initiated
  broker token for that campaign's workspace. It never mutates or spends. Check it in the Portal Audit Explorer: `service=ads`,
  `system.job_run` (`details.job=ads.metrics_sync`, per-campaign counts), `metrics.ingested` per day row, `metrics.fetch_failed` with
  the refusal code; then Portal **Analytics** (platform `reddit`). Reddit reports lag by a few hours; rows without a conversion count are
  quarantined (reported in `metrics.fetch_completed`), not stored as zero.

## Marketing (ad platform connections)

The web app's **Marketing** section signs you in to an ad platform as yourself; only Reddit is enabled. The Hub holds the Proba Reddit app
credentials, exchanges the code, stores the refresh token encrypted per workspace, and hands Ads short-lived access tokens on request
(service-signed, `iss proba-ads`, `aud proba-hub`). The client secret and refresh tokens never reach Ads, the gateway or the browser.
Audit events record connect, account choice, disconnect and refresh failures (never token values), and every campaign action and metrics
pull records the connection id, the ad account, who connected it and who approved the action (or `policy`).

1. Create the app in **Reddit Ads Manager > Business > Developer Portal (Developer Applications)**, as an admin of the business that
   owns the ad account (or migrate an existing reddit.com app there). An app made only at reddit.com/prefs/apps signs you in but the
   Ads API refuses it, and Marketing then shows "Could not list your ad accounts (HTTP 401/403 ...)". Register the redirect URI exactly
   `http://localhost:5180/marketing/reddit/callback` (change the port only if you changed `WEB_HOST_PORT`). Your Reddit login must be a
   member of that business with access to the ad account; accounts merely shared with the business are not listed.
2. Put its client id in `local/keys/reddit_client_id` and its secret in `local/keys/reddit_client_secret` (one line each, `chmod 600`;
   gitignored). Never put them in `local/.env`.
3. `./up.sh --agents` (any profile works for the login itself). `up.sh` generates `local/keys/hub-connections.key` (token encryption) and
   the `ads-service` Ed25519 pair (kid `ads-svc-1`) once, and points the Hub at the two Reddit files when both exist.
4. Sign in to http://localhost:5180, open **Marketing**, click **Connect Reddit**, approve on Reddit (scopes `adsread`, `adsedit`,
   permanent). Back in Marketing, pick the ad account if you have more than one. **Disconnect** revokes the grant on Reddit and deletes it.

Without the two files Marketing shows Reddit as "not set up on this Hub". Status `Reconnect needed` means Reddit refused the refresh token;
Ads then sends nothing to Reddit until you reconnect. Managing ad accounts you do not own may need Reddit's approval.
If Connect fails, the message names the step, HTTP status, Ads API path and Reddit error code; the same fields (never tokens) are in
the Hub log and in the audit trail (`auth.denied`, `details.kind = platform_connection`, `details.provider_error`).
* **Status.** `./status.sh` reports ads-postgres, ads and gateway (and llm) when they exist.

## Raw text of events

Since protocol 0.3.3 an audit event can carry the raw text of what was said: the person's message, the Hub's reply, an explanation, a clarifying question (`content`). It is
**admin-only**, **secrets are masked** by the Hub before it leaves (passwords, tokens, API keys, card numbers become `[REDACTED...]` and are counted), and with `AUDIT_CONTENT_MASK_PII=true` (local default)
emails, phones and IBANs are masked too; names and plans stay. It is **kept apart from the hash chain**: `audit_events` holds only `content_digest` (SHA-256 of the text), the text is in its own ClickHouse table `audit_event_content` (migration 0008).
Changing the text no longer matches the digest; deleting it (retention) leaves the chain valid.

Locally it is **on by default**: `local/.env` gets `AUDIT_CONTENT_ENABLED=true`, `AUDIT_CONTENT_STORE=clickhouse` and `AUDIT_CONTENT_MASK_PII=true` (`up.sh` adds them to an existing `local/.env` too and never changes a value that is
there). One content flag drives the Hub (writes the text), the audit-consumer (stores it) and the audit API (serves it to administrators). **Memory learns that conversation text only when the flag is on.** Set it to `false` to see production's Hub default: the text is never
stored, events say nothing about it and the portal shows no panel. Production compose/env should set `AUDIT_CONTENT_ENABLED` explicitly. `up.sh` runs the ClickHouse migrations itself before the consumer starts, so a `local/.env` and volumes from before 0008 are upgraded by `./up.sh`.

### How to see and test it

1. **Start and seed** (from `local/`):
   ```bash
   ./up.sh            # migrations incl. 0008 run first; raw text is on
   ./seed.sh          # ends with a table of the texts stored: user_message, brain_reply, brain_clarification (and how many secrets were masked)
   ```
2. **Run the automated checks**: `./verify.sh` (or `--quick`). Step 12 is the raw-text step; every line says what it proved (stored apart, masked, admin gets the text, digest recomputed outside the API, viewer gets nothing, reads audited, chain intact).
3. **Look at it in the database** (what is stored, and what is not):
   ```bash
   ./sql.sh "SELECT kind, count() texts, sum(redactions) masked, max(original_length) longest FROM audit_event_content FINAL GROUP BY kind"
   ./sql.sh "SELECT event_id, kind, redactions, text FROM audit_event_content FINAL WHERE redactions > 0"        # the password is [REDACTED]
   ./sql.sh "SELECT action, content_digest FROM audit_events WHERE content_digest IS NOT NULL LIMIT 5"           # the chain holds only the digest
   ```
4. **Look at it through the API, as an admin and as a viewer** (the two static tokens exist for scripts only; they are refused in production):
   ```bash
   set -a; . .env; set +a
   EV=$(. ./lib.sh; load_env; ch "SELECT toString(event_id) FROM audit_events WHERE action='thread.message_received' AND content_digest IS NOT NULL ORDER BY occurred_at DESC LIMIT 1")   # plain id, no table
   curl -s -H "authorization: Bearer $AUDIT_API_LOCAL_TOKEN"        http://localhost:3400/v1/events/$EV/content | jq    # admin: text, kind, redactions, contentDigest, verified
   curl -s -H "authorization: Bearer $AUDIT_API_LOCAL_TOKEN"        http://localhost:3400/v1/events/$EV | jq            # admin: hasContent + contentDigest, never the text
   curl -s -H "authorization: Bearer $AUDIT_API_LOCAL_VIEWER_TOKEN" http://localhost:3400/v1/events/$EV | jq            # viewer: hasContent only
   curl -s -H "authorization: Bearer $AUDIT_API_LOCAL_VIEWER_TOKEN" http://localhost:3400/v1/events/$EV/content | jq     # viewer: 403
   ./sql.sh "SELECT action, details FROM audit_events WHERE service='audit-api' AND position(details,'contentIncluded') > 0 ORDER BY occurred_at DESC LIMIT 3"   # each text read is itself audited, without the text
   ```
5. **See it in the portal** (Proba Insights): needs a real Firebase sign-in, see below.

### Sign in to the portal locally (the Firebase-config route)

The portal accepts **only Firebase sign-in**. There is no access key, token field or development login in it, and none is added for local use: you sign in with a real account of a Firebase project, the
audit API verifies that account's ID token itself and decides the role from `local/.env`. (The static tokens above belong to the audit API's script access and cannot sign anyone in to the portal.)

1. **Firebase project.** Use the one of `proba-web` / `proba-hub`, or any project of yours. In the Firebase console: *Authentication > Sign-in method*: enable *Email/Password* and/or *Google*; *Authentication > Users*: add the accounts
   (one for the administrator, optionally a second for a viewer); *Authentication > Settings > Authorized domains*: make sure `localhost` is listed.
   The audit API only accepts a **verified** email: a Google account is verified; an Email/Password account becomes verified when it opens the verification email (*Users > ⋮ > Send verification email*).
2. **Firebase web config into `local/.env`** (public identifiers from *Project settings > Your apps > Web app*; keep them out of git): `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_APP_ID`.
3. **Make the audit API verify those tokens and name the people**, in `local/.env`:
   ```
   AUDIT_API_TOKEN_VERIFIER=firebase
   AUDIT_API_ADMIN_EMAILS=you@yourcompany.com          # administrator: sees Integrity and the Raw text panel
   AUDIT_API_ALLOWED_EMAILS=colleague@yourcompany.com   # viewer: no Integrity, no raw text (an empty list allows nobody)
   ```
   While the verifier is `firebase`, the static tokens do not work, so `verify.sh` skips the audit-API checks (including step 12): switch back to `static` to run them.
4. **Start with the portal**: `./up.sh --portal` (re-run it after editing `local/.env`; containers read it at start). The portal is built from a snapshot of `origin/main` of your `proba-portal` checkout; until the
   Raw text panel is merged there, build it from its branch: `PROBA_REF=origin/feat/content-panel ./up.sh --portal` (the other checkouts fall back to their `main`).
5. `./seed.sh` if you have not yet (data from before the flag was on has no text), then open **http://localhost:3410** and sign in as the administrator.
6. **What you should see**
   * *Traces*: pick a trace from the seed (for example the one printed for "send_message with a password (masked)"; `local/.state/seed-traces.tsv` lists them, and `http://localhost:3410/#/traces/<traceId>` opens one).
     Below the step list there is a **Raw text** panel: each text with its kind ("Message from a person", "Reply", "Clarifying question"), the text, its length, **Secrets masked: 1** where the password was, a green "Matches the audit trail record", and **Copy text**.
   * Click **Open step** (or a step in the list): the event record shows the same text under **Raw text**, above the raw JSON.
   * Sign out and sign in as the viewer: the same trace has **no** Raw text panel and no heading for it; the address bar and the browser console never contain the text.
   * As the administrator, `./sql.sh "SELECT action, details FROM audit_events WHERE service='audit-api' AND position(details,'contentIncluded') > 0 ORDER BY occurred_at DESC LIMIT 3"` shows that opening the panel was itself audited.
   * With `AUDIT_CONTENT_ENABLED=false` in `local/.env` and `./up.sh --portal` again, the panel is gone for everyone (the API answers `content_disabled`; the portal shows nothing).

## Troubleshooting

* **"port ... is already in use"**: `up.sh` lists which port and which service. Change it in `local/.env` (for example `HUB_HOST_PORT=3301`) and run `./up.sh` again. Ports owned by this stack's own containers are not a clash.
* **A service is `unhealthy`**: `docker compose -p proba-local --env-file .env -f docker-compose.yml logs <service>` from `local/`. The audit services wait for ClickHouse and Redis, the Hub for Postgres.
* **Build is slow or fails**: a cold first build downloads base images and installs dependencies (several minutes; with a warm Docker cache it took about 30 s). Re-run `./up.sh`; the layers are cached. `./reset.sh --images` forces a rebuild.
* **You want newer code from a sibling repo**: `git fetch` there (main is snapshotted from `origin/main`), then `./up.sh` (it rebuilds when the snapshot's commit changed).
* **No Raw text panel / `hasContent` never appears**: check that `AUDIT_CONTENT_ENABLED=true` in `local/.env` (Hub, consumer and API share it), that the Hub, consumer and API were restarted after changing it (`./up.sh`), and that the 0008 migration ran (`./sql.sh "SHOW TABLES"` lists `audit_event_content`; `./up.sh` runs it). Events recorded while the flag was off have no text.
* **The portal says "You don't have access"**: your Firebase email must be verified and listed in `AUDIT_API_ADMIN_EMAILS` or `AUDIT_API_ALLOWED_EMAILS`, and `AUDIT_API_TOKEN_VERIFIER=firebase`, `FIREBASE_PROJECT_ID` must match the project you signed in to.
* **Start from nothing**: `./reset.sh --yes` (add `--env` to regenerate the secrets). Existing sessions and audit history are lost with the volumes.
* **`verify.sh` step 10 fails right after the first start**: the ingester needs a minute to fetch the first observations and for the rollup to run. Wait and re-run.
* **Docker memory**: if ClickHouse is killed (exit 137), give Docker more memory.
* **The web app's container shows unhealthy upstream**: `proba-web`'s own healthcheck uses `localhost`, which resolves to IPv6 in the Alpine image while nginx listens on IPv4. `local/docker-compose.yml` overrides it with `127.0.0.1`.
* **`./up.sh --memory` says it cannot snapshot or build proba-memory**: the checkout must exist at `PROBA_MEMORY_DIR` and have a `Dockerfile` on the ref (`PROBA_REF`). Its image build installs the protocol package from a git tag, so it needs network access.
* **No memories after `./seed.sh`**: check `docker compose -p proba-local --env-file .env -f docker-compose.yml logs memory-ingestor`, that `AUDIT_CONTENT_ENABLED=true`, and that `memory-ingestor` and `hub` share the same Redis (they do by default). Memories are written only for events that carry something to learn from.
* **Other `proba-audit-*` containers** (a proba-audit development stack) are never touched by these scripts; they only see `proba-local-*`.
