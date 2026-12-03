#!/usr/bin/env bash
# Read-only smoke checks against a deployed single-VM stack. Makes GET requests only:
# no sign-in, no ads, no spend. Needs curl.
#   BASE_URL=https://proba.smallseedlabs.com PORTAL_URL=https://portal.smallseedlabs.com ./deploy/scripts/smoke.sh
set -euo pipefail
BASE_URL="${BASE_URL:-}"
[ -n "$BASE_URL" ] || { echo "set BASE_URL (e.g. https://proba.smallseedlabs.com)" >&2; exit 2; }
BASE_URL="${BASE_URL%/}"
fail=0
check() { # name url expected-status
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$2" || echo 000)"
  if [ "$code" = "$3" ]; then echo "ok   $1 ($code)"; else echo "FAIL $1 (got $code, want $3)"; fail=1; fi
}
case "$BASE_URL" in https://*) echo "ok   https scheme" ;; *) echo "FAIL BASE_URL must be https"; fail=1 ;; esac
check "web UI"                      "$BASE_URL/"                                   200
check "web OAuth callback route"    "$BASE_URL/marketing/meta/callback"            200
check "hub /health"                 "$BASE_URL/health"                             200
check "hub /ready"                  "$BASE_URL/ready"                              200
check "privacy policy page"         "$BASE_URL/privacy"                            200
check "data deletion page"          "$BASE_URL/data-deletion"                      200
check "internal API not public"     "$BASE_URL/v1/internal/authorize"              404
check "dev login not public"        "$BASE_URL/dev/login"                          404
check "API requires sign-in"        "$BASE_URL/v1/auth/me"                         401
PORTAL_URL="${PORTAL_URL:-}"
if [ -n "$PORTAL_URL" ]; then
  PORTAL_URL="${PORTAL_URL%/}"
  check "portal UI"                 "$PORTAL_URL/"                                 200
  check "portal audit API gated"    "$PORTAL_URL/api/v1/events"                    401
  # Narrow gateway admin learning path only (docs/GATEWAY_ADMIN_LEARNING.md). 401 = reachable + auth required.
  check "gateway learning gated"    "$PORTAL_URL/gateway-admin/v1/admin/learning/needs" 401
fi
[ "$fail" = 0 ] && echo "smoke passed (read-only; service-level checks are in docs/DEPLOY_SINGLE_VM.md)" || { echo "smoke FAILED"; exit 1; }
