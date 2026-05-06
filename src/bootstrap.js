// bootstrap — generates Reticulum/Phoenix/Guardian/PostgREST secrets, writes
// the docker-compose .env file and the Reticulum permissions keypair. Replaces
// the host-side install.sh that AppStoreLab previously fetched from
// raw.githubusercontent.com at install time.
//
// Idempotent. On re-run:
//   - existing perms.key.pem / perms.pub.pem are reused (regenerating would
//     invalidate every minted Guardian token);
//   - existing secrets in .env are preserved;
//   - framework env vars (APP_DOMAIN, APP_PUBLIC_IP_DASH, ...) are *always*
//     refreshed in .env. This is deliberate — the empty-IP_DASH outage we hit
//     came from those vars being shadowed by an old .env on redeploy.
//   - config.toml.template is always rewritten from the bundled template, so
//     template updates ship with image upgrades.

import { Buffer } from "node:buffer";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { optEnv } from "./lib/env.js";
import { makeLog } from "./lib/log.js";

const log = makeLog("bootstrap");
const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = resolve(__dirname, "..", "templates");

// Output dirs are configurable so the same image can be run against a
// scratch tmpdir in CI. Defaults match the bind mounts documented in main.js.
const APP_DIR = optEnv("HUBS_APP_DIR", "/data/hubs");
const COMPOSE_DIR = optEnv("HUBS_COMPOSE_DIR", "/data/compose");

const PERMS_PRIV = resolve(APP_DIR, "perms.key.pem");
const PERMS_PUB = resolve(APP_DIR, "perms.pub.pem");
const TEMPLATE_DST = resolve(APP_DIR, "config.toml.template");
const TEMPLATE_SRC = resolve(TEMPLATES_DIR, "config.toml.template");
const ENV_FILE = resolve(COMPOSE_DIR, ".env");

const PUID = parseInt(optEnv("PUID", "1000"), 10);
const PGID = parseInt(optEnv("PGID", "1000"), 10);

// Framework passthrough. These must be in .env (not just the shell env)
// because docker compose's --env-file pass shadows shell vars at deploy
// time; without them the Caddy labels would resolve as "hubs-.nip.io" and
// CF Worker requests would fall through to the catch-all (200, 0 bytes).
const FRAMEWORK_VARS = [
  "APP_DOMAIN",
  "APP_PUBLIC_IP_DASH",
  "APP_PUBLIC_IPV4",
  "APP_EMAIL",
  "PUID",
  "PGID",
];

// Order matters only for human readability of the resulting .env.
const SECRET_KEYS = [
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
  "POSTGRES_DB",
  "PGRST_DB_URI",
  "PGRST_JWT_SECRET",
  "turkeyCfg_DB_USER",
  "turkeyCfg_DB_PASS",
  "turkeyCfg_DB_NAME",
  "turkeyCfg_NODE_COOKIE",
  "turkeyCfg_GUARDIAN_KEY",
  "turkeyCfg_PHX_KEY",
  "turkeyCfg_DASHBOARD_ACCESS_KEY",
  "turkeyCfg_POSTGREST_PASSWORD",
  "turkeyCfg_PERMS_KEY",
];

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function rand(bytes) {
  return randomBytes(bytes).toString("hex");
}

function parseEnv(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function serializeEnv(map) {
  const lines = [
    "# Framework passthrough — must be present here because compose's --env-file",
    '# pass shadows shell env vars; without these the Caddy labels resolve as',
    '# "hubs-.nip.io" and CF Worker requests fall through to the catch-all.',
  ];
  for (const k of FRAMEWORK_VARS) lines.push(`${k}=${map[k] ?? ""}`);
  lines.push("");
  for (const k of SECRET_KEYS) {
    if (map[k] !== undefined) lines.push(`${k}=${map[k]}`);
  }
  return lines.join("\n") + "\n";
}

function generateRsaKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  return {
    priv: privateKey
      .export({ format: "pem", type: "pkcs1" })
      .toString("utf8"),
    pub: publicKey.export({ format: "pem", type: "spki" }).toString("utf8"),
  };
}

function jwkFromPrivPem(privPem) {
  // Node's built-in JWK exporter already produces base64url-encoded n/e —
  // no need for the openssl-modulus + python-base64url dance install.sh used.
  const jwk = createPublicKey(privPem).export({ format: "jwk" });
  return JSON.stringify({ alg: "RS256", kty: jwk.kty, n: jwk.n, e: jwk.e });
}

// Reticulum's entrypoint runs the env value through sed's replacement field,
// which translates "\n" back into newlines and breaks TOML parsing. We need
// "\\n" (literal backslash-backslash-n) so sed emits "\n" (2 chars) into the
// .toml — TOML then parses that as an escaped newline in the basic string.
function escapePermsKeyForToml(privPem) {
  return privPem.split("\n").join("\\\\n");
}

function chownIgnoreErr(path, uid, gid) {
  try {
    chownSync(path, uid, gid);
  } catch {
    // chown often fails when the bind mount is on a fs that doesn't support
    // it (e.g., 9p in dev). Not critical — ownership matters for runtime
    // perms only when the host is Linux + ext4/btrfs/etc.
  }
}

async function main() {
  ensureDir(APP_DIR);
  ensureDir(COMPOSE_DIR);
  ensureDir(resolve(APP_DIR, "pgdata"));
  ensureDir(resolve(APP_DIR, "retstorage"));

  // Always overwrite the config template — image upgrades are how template
  // changes ship to existing installs.
  writeFileSync(TEMPLATE_DST, readFileSync(TEMPLATE_SRC));
  log(`wrote ${TEMPLATE_DST}`);

  let priv;
  let pub;
  if (existsSync(PERMS_PRIV) && existsSync(PERMS_PUB)) {
    priv = readFileSync(PERMS_PRIV, "utf8");
    pub = readFileSync(PERMS_PUB, "utf8");
    log("perms.key.pem reused");
  } else {
    log("generating new RSA keypair (2048 bits)");
    const generated = generateRsaKeypair();
    priv = generated.priv;
    pub = generated.pub;
    writeFileSync(PERMS_PRIV, priv);
    writeFileSync(PERMS_PUB, pub);
  }

  const existing = existsSync(ENV_FILE)
    ? parseEnv(readFileSync(ENV_FILE, "utf8"))
    : {};

  const dbUser = existing.POSTGRES_USER || "postgres";
  const dbPass = existing.POSTGRES_PASSWORD || rand(24);
  const dbName = existing.POSTGRES_DB || "ret_production";

  const merged = {
    // Framework: always refreshed from current env.
    APP_DOMAIN: optEnv("APP_DOMAIN", ""),
    APP_PUBLIC_IP_DASH: optEnv("APP_PUBLIC_IP_DASH", ""),
    APP_PUBLIC_IPV4: optEnv("APP_PUBLIC_IPV4", ""),
    APP_EMAIL: optEnv("APP_EMAIL", ""),
    PUID: String(PUID),
    PGID: String(PGID),

    // Secrets: preserve if present, generate otherwise.
    POSTGRES_USER: dbUser,
    POSTGRES_PASSWORD: dbPass,
    POSTGRES_DB: dbName,
    PGRST_DB_URI:
      existing.PGRST_DB_URI ||
      `postgres://${dbUser}:${dbPass}@db:5432/${dbName}`,
    PGRST_JWT_SECRET: existing.PGRST_JWT_SECRET || jwkFromPrivPem(priv),
    turkeyCfg_DB_USER: dbUser,
    turkeyCfg_DB_PASS: dbPass,
    turkeyCfg_DB_NAME: dbName,
    turkeyCfg_NODE_COOKIE: existing.turkeyCfg_NODE_COOKIE || rand(32),
    turkeyCfg_GUARDIAN_KEY: existing.turkeyCfg_GUARDIAN_KEY || rand(48),
    turkeyCfg_PHX_KEY: existing.turkeyCfg_PHX_KEY || rand(48),
    turkeyCfg_DASHBOARD_ACCESS_KEY:
      existing.turkeyCfg_DASHBOARD_ACCESS_KEY || rand(24),
    turkeyCfg_POSTGREST_PASSWORD:
      existing.turkeyCfg_POSTGREST_PASSWORD || rand(24),
    // Always re-derive from priv — cheap and keeps it in sync if the keypair
    // is ever rotated out-of-band.
    turkeyCfg_PERMS_KEY: escapePermsKeyForToml(priv),
  };

  writeFileSync(ENV_FILE, serializeEnv(merged), { mode: 0o600 });
  chmodSync(PERMS_PRIV, 0o600);

  for (const f of [ENV_FILE, PERMS_PRIV, PERMS_PUB, TEMPLATE_DST]) {
    chownIgnoreErr(f, PUID, PGID);
  }

  log(`wrote ${ENV_FILE}`);
  log("bootstrap complete");
}

main().catch((err) => {
  console.error("[bootstrap] fatal:", err.message ?? err);
  process.exit(1);
});
