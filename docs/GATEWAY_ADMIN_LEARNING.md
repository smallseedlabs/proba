# Gateway admin learning (public edge path)

Manual learning endpoints on `proba-llm-gateway` (`POST /v1/admin/learning/run`, `GET /v1/admin/learning/needs`) mount only when `FIREBASE_PROJECT_ID` is set. Callers must present a **Firebase ID token** whose verified email is on `GATEWAY_ADMIN_EMAILS`. Auth is `Authorization: Bearer <Firebase ID token>` (same pattern as audit-api / memory-api admin routes; see gateway `src/auth/admin-auth.ts`).

The gateway Swarm service stays **overlay-only** (no published ports). Do **not** set `INGRESS_PUBLIC=true` — the process and `scripts/check-stack-security.mjs` both refuse it. The only public reachability is a **narrow Caddy path** on the Portal host.

## Public URL

| Upstream (internal) | Public |
|---|---|
| `GET  http://gateway:3700/v1/admin/learning/needs` | `GET  https://portal.smallseedlabs.com/gateway-admin/v1/admin/learning/needs` |
| `POST http://gateway:3700/v1/admin/learning/run` | `POST https://portal.smallseedlabs.com/gateway-admin/v1/admin/learning/run` |

Caddy matches only `/gateway-admin/v1/admin/learning` and `/gateway-admin/v1/admin/learning/*`, strips the `/gateway-admin` prefix, and proxies to `gateway:3700`. Other gateway routes (`/v1/runs`, `/ready`, guardrails, …) are **not** exposed.

## Config (stack + operator.env)

In `deploy/stacks/70-gateway.yml` (same interpolation style as memory’s Firebase project):

- `FIREBASE_PROJECT_ID: ${FIREBASE_PROJECT_ID:?set FIREBASE_PROJECT_ID}`
- `GATEWAY_ADMIN_EMAILS: ${GATEWAY_ADMIN_EMAILS:?set GATEWAY_ADMIN_EMAILS}`

Set them in untracked `operator.env` (see `deploy/operator.example.env`). The production project id is `proba-c0d4e`; admin emails are operator config (comma-separated, lowercased by the gateway).

## Get a Firebase ID token

Prefer the Portal session (same Firebase project as Hub / audit):

1. Sign in at `https://portal.smallseedlabs.com` with an email listed in `GATEWAY_ADMIN_EMAILS` (email must be verified).
2. In that tab’s DevTools console, load the Firebase web SDK against the same public config and read the persisted user:

```js
// Paste once while signed into the Portal. Uses the public web config already baked into the Portal build.
const [{ initializeApp }, { getAuth }] = await Promise.all([
  import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
  import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js'),
]);
const app = initializeApp({
  apiKey: prompt('FIREBASE_API_KEY'),
  authDomain: prompt('FIREBASE_AUTH_DOMAIN'),
  projectId: 'proba-c0d4e',
  appId: prompt('FIREBASE_APP_ID'),
});
const auth = getAuth(app);
await auth.authStateReady();
const token = await auth.currentUser?.getIdToken();
console.log(token ?? 'not signed in for this Firebase app config');
copy(token);
```

Or mint a token with the Firebase Auth REST API (public web API key from operator env — not a server secret):

```bash
# Password sign-in (returns idToken).
curl -sS "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$FIREBASE_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$ADMIN_EMAIL\",\"password\":\"$ADMIN_PASSWORD\",\"returnSecureToken\":true}" \
  | jq -r .idToken
```

Google / IdP users can use `accounts:signInWithIdp` the same way, then read `idToken`.

Do not commit tokens, passwords, or API responses into git.

## Example curl

```bash
export TOKEN='…firebase id token…'
export BASE='https://portal.smallseedlabs.com/gateway-admin'

# List learning needs
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/admin/learning/needs"

# Trigger one learning run
curl -sS -X POST -H "Authorization: Bearer $TOKEN" \
  "$BASE/v1/admin/learning/run"
```

Expected without a token: **401**. Wrong / non-admin email: **403**. Admin routes not configured (`FIREBASE_PROJECT_ID` empty): **503** `admin_unavailable` (or routes not mounted). Learning scheduler busy: **409** on `POST …/run`.

## Apply on the VM (no `docker stack deploy`)

After this change is on the host (git pull of the deploy repo), update the running gateway env and reload Caddy. Service name is `proba-gateway_gateway` (stack `proba-gateway`, service `gateway`).

```bash
# 1) Enable Firebase admin auth on the gateway (recreates the task)
docker service update \
  --env-add FIREBASE_PROJECT_ID=proba-c0d4e \
  --env-add GATEWAY_ADMIN_EMAILS=sangam.sangamdubey@gmail.com \
  proba-gateway_gateway

# 2) Reload the edge proxy with the new Caddyfile (bind-mounted from deploy/edge/)
# Prefer a config reload so the TLS cert volume stays put:
docker compose -f deploy/edge/compose.yml exec caddy \
  caddy reload --config /etc/caddy/Caddyfile

# If reload is unavailable, recreate the caddy container instead:
# docker compose -f deploy/edge/compose.yml up -d
```

Confirm the learning path is gated and the rest of the gateway is still private:

```bash
# 401 = route reachable, auth required
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://portal.smallseedlabs.com/gateway-admin/v1/admin/learning/needs

# Must NOT hit the gateway (falls through to Portal SPA → 200 HTML, not JSON /ready)
curl -sS -o /dev/null -w '%{http_code}\n' \
  https://portal.smallseedlabs.com/gateway-admin/ready
```

Keep `FIREBASE_PROJECT_ID` / `GATEWAY_ADMIN_EMAILS` in `operator.env` so a later full stack deploy does not drop them.
