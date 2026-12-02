#!/usr/bin/env node
/**
 * Idempotently ensure the gateway→memory Ed25519 service keypair for production.
 *
 * Writes (never prints key material):
 *   $PROBA_KEYS_DIR/gateway-memory.private.pem   PKCS#8 PEM, mode 0600
 * Appends public JWK (kid gateway-memory-1) to the JWKS file that becomes Docker
 * secret `context_service_public_jwks` (memory-api CONTEXT_SERVICE_PUBLIC_KEY_FILE),
 * without removing existing keys.
 *
 * Usage (operator host only; paths are examples):
 *   node deploy/scripts/generate-gateway-memory-keypair.mjs \
 *     --keys-dir /etc/proba/keys \
 *     --jwks /etc/proba/secret-src/context_service_public_jwks
 *
 * Env defaults: PROBA_KEYS_DIR, CONTEXT_SERVICE_PUBLIC_JWKS_FILE (or SECRETS_DIR/context_service_public_jwks).
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KID = 'gateway-memory-1';
const PEM_NAME = 'gateway-memory.private.pem';

function usage(exitCode = 0) {
  const self = fileURLToPath(import.meta.url);
  process.stdout.write(
    `Usage: node ${self} --keys-dir <dir> --jwks <jwks-file>\n` +
      `  --keys-dir   Host dir for private PEMs (default: $PROBA_KEYS_DIR or /etc/proba/keys)\n` +
      `  --jwks       Path to context_service_public_jwks source file (append-only)\n` +
      `  -h, --help   Show this help\n`
  );
  process.exit(exitCode);
}

function die(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  let keysDir = process.env.PROBA_KEYS_DIR || '/etc/proba/keys';
  let jwksPath =
    process.env.CONTEXT_SERVICE_PUBLIC_JWKS_FILE ||
    (process.env.SECRETS_DIR
      ? resolve(process.env.SECRETS_DIR, 'context_service_public_jwks')
      : '');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') usage(0);
    if (a === '--keys-dir') {
      keysDir = argv[++i] || die('--keys-dir requires a path');
      continue;
    }
    if (a === '--jwks') {
      jwksPath = argv[++i] || die('--jwks requires a path');
      continue;
    }
    die(`unknown option: ${a}`);
  }
  if (!jwksPath) {
    die('set --jwks or CONTEXT_SERVICE_PUBLIC_JWKS_FILE or SECRETS_DIR');
  }
  return { keysDir: resolve(keysDir), jwksPath: resolve(jwksPath) };
}

function loadJwks(path) {
  if (!existsSync(path)) {
    return { keys: [] };
  }
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return { keys: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    die(`JWKS file is not valid JSON: ${path}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) {
    die(`JWKS file must be { "keys": [...] }: ${path}`);
  }
  return parsed;
}

function publicJwkFromPrivatePem(pem) {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    die(`${PEM_NAME} is not an Ed25519 private key`);
  }
  const pub = createPublicKey(privateKey).export({ format: 'jwk' });
  return { ...pub, kid: KID, alg: 'EdDSA', use: 'sig' };
}

function main() {
  const { keysDir, jwksPath } = parseArgs(process.argv.slice(2));
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(jwksPath), { recursive: true, mode: 0o700 });

  const pemPath = resolve(keysDir, PEM_NAME);
  let createdPem = false;
  let pem;

  if (existsSync(pemPath)) {
    pem = readFileSync(pemPath, 'utf8');
  } else {
    const { privateKey } = generateKeyPairSync('ed25519');
    pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    writeFileSync(pemPath, pem, { mode: 0o600 });
    createdPem = true;
  }
  chmodSync(pemPath, 0o600);

  const pubJwk = publicJwkFromPrivatePem(pem);
  const jwks = loadJwks(jwksPath);
  const existingIdx = jwks.keys.findIndex((k) => k && k.kid === KID);
  let jwksAction = 'unchanged';

  if (existingIdx >= 0) {
    // Idempotent: kid already present; do not replace or remove other keys.
    jwksAction = 'kid-already-present';
  } else {
    jwks.keys.push(pubJwk);
    writeFileSync(jwksPath, `${JSON.stringify(jwks, null, 2)}\n`, { mode: 0o644 });
    jwksAction = 'appended';
  }

  // Paths and actions only — never key material.
  process.stdout.write(
    `${JSON.stringify(
      {
        kid: KID,
        privatePemPath: pemPath,
        privatePemCreated: createdPem,
        jwksPath,
        jwksAction,
        jwksKeyCount: jwks.keys.length,
      },
      null,
      2
    )}\n`
  );
}

main();
