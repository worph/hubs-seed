import { Buffer } from "node:buffer";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = resolve(__dirname, "..", "assets");

const optEnv = (k, fallback = "") => {
  const v = process.env[k];
  return v === undefined || v === "" ? fallback : v;
};

const requireEnv = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env var: ${k}`);
  return v;
};

const RET_INTERNAL = optEnv("RET_INTERNAL_URL", "https://hubs-reticulum:4000");

// Token sources, in order of precedence:
//   1. ADMIN_TOKEN — pre-minted Guardian JWT (advanced)
//   2. DASHBOARD_ACCESS_KEY (or _FILE) + APP_EMAIL — mint via /api-internal/v1/make_auth_token_for_email
//   3. SECRETS_ENV_FILE + APP_EMAIL — read DASHBOARD_ACCESS_KEY from a Reticulum secrets.env
const ADMIN_TOKEN_DIRECT = optEnv("ADMIN_TOKEN");
const DASHBOARD_ACCESS_KEY = optEnv("DASHBOARD_ACCESS_KEY");
const DASHBOARD_ACCESS_KEY_FILE = optEnv("DASHBOARD_ACCESS_KEY_FILE");
const SECRETS_ENV_FILE = optEnv("SECRETS_ENV_FILE");

// Asset sources — URL takes precedence; otherwise the bundled defaults under
// /app/assets are used. Override SCENE_GLB_URL etc. to ship a different scene
// without rebuilding the image.
const SCENE_GLB_URL = optEnv("SCENE_GLB_URL");
const SCENE_SCREENSHOT_URL = optEnv("SCENE_SCREENSHOT_URL");
const SCENE_SPOKE_URL = optEnv("SCENE_SPOKE_URL");
const APP_LOGO_URL = optEnv("APP_LOGO_URL");
const APP_HOME_BACKGROUND_URL = optEnv("APP_HOME_BACKGROUND_URL");

const DEFAULT_GLB_PATH = resolve(ASSETS_DIR, "scene.glb");
const DEFAULT_SHOT_PATH = resolve(ASSETS_DIR, "scene.png");
const DEFAULT_SPOKE_PATH = resolve(ASSETS_DIR, "scene.spoke");
const DEFAULT_LOGO_PATH = resolve(ASSETS_DIR, "logo.png");
const DEFAULT_HOME_BG_PATH = resolve(ASSETS_DIR, "home_background.png");

const SCENE_NAME = optEnv("SCENE_NAME", "World Lounge");
const SCENE_DESCRIPTION = optEnv(
  "SCENE_DESCRIPTION",
  "A relaxed lounge to gather in. Replace via the admin panel or open the .spoke file in Spoke to remix."
);
const SCENE_ATTRIBUTIONS = optEnv("SCENE_ATTRIBUTIONS", "");
const APP_NAME = optEnv("APP_NAME", "Hubs");

const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 5 * 60_000;

// Reticulum's internal cert is self-signed.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const log = (...a) => console.log("[seed]", ...a);

let ADMIN_TOKEN = "";

const ret = (path, init = {}) =>
  fetch(`${RET_INTERNAL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      ...(init.headers ?? {}),
    },
  });

function readDashboardKey() {
  if (DASHBOARD_ACCESS_KEY) return DASHBOARD_ACCESS_KEY;
  if (DASHBOARD_ACCESS_KEY_FILE) {
    return readFileSync(DASHBOARD_ACCESS_KEY_FILE, "utf8").trim();
  }
  if (SECRETS_ENV_FILE) {
    const txt = readFileSync(SECRETS_ENV_FILE, "utf8");
    const m =
      txt.match(/^DASHBOARD_ACCESS_KEY=(.+)$/m) ||
      txt.match(/^turkeyCfg_DASHBOARD_ACCESS_KEY=(.+)$/m);
    if (!m) {
      throw new Error(`DASHBOARD_ACCESS_KEY not found in ${SECRETS_ENV_FILE}`);
    }
    return m[1].trim();
  }
  return null;
}

async function mintToken() {
  if (ADMIN_TOKEN_DIRECT) return ADMIN_TOKEN_DIRECT;
  const key = readDashboardKey();
  if (!key) {
    throw new Error(
      "No auth source: provide ADMIN_TOKEN, or DASHBOARD_ACCESS_KEY[_FILE], or SECRETS_ENV_FILE."
    );
  }
  const email = requireEnv("APP_EMAIL");
  const r = await fetch(`${RET_INTERNAL}/api-internal/v1/make_auth_token_for_email`, {
    method: "POST",
    headers: {
      "x-ret-dashboard-access-key": key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email }),
  });
  if (!r.ok) {
    throw new Error(
      `mint token via /api-internal/v1/make_auth_token_for_email failed: ${r.status} ${await r.text()}`
    );
  }
  const tok = (await r.text()).trim();
  if (!/^ey[A-Za-z0-9_-]+\.ey[A-Za-z0-9_-]+\./.test(tok)) {
    throw new Error(`mint endpoint returned non-JWT response: ${tok.slice(0, 80)}`);
  }
  return tok;
}

async function waitForReady() {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${RET_INTERNAL}/health`);
      if (r.ok) return log("reticulum /health 200");
    } catch {}
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
  throw new Error("Timed out waiting for reticulum /health");
}

async function alreadySeeded() {
  const r = await fetch(
    `${RET_INTERNAL}/api/v1/media/search?source=scene_listings&filter=default`
  );
  if (!r.ok) return false;
  const body = await r.json();
  const seeded = Array.isArray(body?.entries) && body.entries.length > 0;
  if (seeded) log(`found ${body.entries.length} existing default scene(s) — skipping`);
  return seeded;
}

async function loadAsset(url, fallbackPath, defaultContentType) {
  const r = await tryLoadAsset(url, fallbackPath, defaultContentType);
  if (!r) throw new Error(`Asset missing: no URL and no bundled file at ${fallbackPath}`);
  return r;
}

async function tryLoadAsset(url, fallbackPath, defaultContentType) {
  if (url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`GET ${url} ${r.status}`);
    const ct = r.headers.get("content-type") || defaultContentType;
    return { buf: Buffer.from(await r.arrayBuffer()), contentType: ct, source: url };
  }
  if (!existsSync(fallbackPath)) return null;
  return {
    buf: readFileSync(fallbackPath),
    contentType: defaultContentType,
    source: fallbackPath,
  };
}

async function uploadMedia(buf, filename, contentType, { withPromotionToken = false } = {}) {
  // For scene assets: do NOT set promotion_mode=with_token. The scene-create
  // path calls Storage.promote_optional with a 2-tuple (id, key) and passes nil
  // as the promotion_token, so files uploaded with a promotion_token can't be
  // promoted through that path.
  // For app_config files (logo, etc.): DO set promotion_mode=with_token.
  // Reticulum's AppConfig.write_config_value calls Storage.promote with the
  // promotion_token explicitly, and the resulting OwnedFile is served at
  // /files/<uuid>.<ext> without requiring the access_token query param.
  const form = new FormData();
  const blob = new Blob([buf], { type: contentType });
  form.append("media", blob, filename);
  if (withPromotionToken) form.append("promotion_mode", "with_token");
  const r = await ret("/api/v1/media", { method: "POST", body: form });
  if (!r.ok) throw new Error(`POST /media ${r.status}: ${await r.text()}`);
  const body = await r.json();
  return {
    file_id: body.file_id,
    access_token: body.meta?.access_token,
    promotion_token: body.meta?.promotion_token,
  };
}

async function createScene(modelRefs, screenshotRefs, spokeRefs) {
  const payload = {
    scene: {
      name: SCENE_NAME,
      description: SCENE_DESCRIPTION,
      attributions: SCENE_ATTRIBUTIONS
        ? { extras: SCENE_ATTRIBUTIONS, content: [] }
        : undefined,
      model_file_id: modelRefs.file_id,
      model_file_token: modelRefs.access_token,
      // screenshot/scene file refs are optional — omitted when null so Reticulum
      // sees nil and skips promotion (Storage.promote_optional handles {nil,nil}).
      screenshot_file_id: screenshotRefs?.file_id,
      screenshot_file_token: screenshotRefs?.access_token,
      scene_file_id: spokeRefs?.file_id,
      scene_file_token: spokeRefs?.access_token,
      allow_remixing: true,
      allow_promotion: true,
    },
  };
  const r = await ret("/api/v1/scenes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`POST /scenes ${r.status}: ${await r.text()}`);
  const body = await r.json();
  const scene = body?.scenes?.[0] ?? body;
  log(`scene created: scene_id=${scene?.scene_id}`);
  return scene;
}

async function lookupSceneByID(sceneSid) {
  // The integer PKs/FKs in Reticulum exceed JS Number.MAX_SAFE_INTEGER
  // (~9e15). Reading them as JSON numbers loses precision. The ret0_admin
  // view exposes a stringified counterpart for every bigint column with a
  // `_text_id` prefix. We select those and treat them as opaque strings.
  const r = await ret(
    `/api/postgrest/scenes?scene_sid=eq.${encodeURIComponent(sceneSid)}&select=_text_id,name,description,attributions`
  );
  if (!r.ok) throw new Error(`GET postgrest/scenes ${r.status}: ${await r.text()}`);
  const rows = await r.json();
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`scene with sid=${sceneSid} not found in postgrest`);
  }
  return rows[0];
}

async function lookupOwnedFileTextId(fileUuid) {
  const r = await ret(
    `/api/postgrest/owned_files?owned_file_uuid=eq.${encodeURIComponent(fileUuid)}&select=_text_id`
  );
  if (!r.ok) throw new Error(`GET postgrest/owned_files ${r.status}: ${await r.text()}`);
  const rows = await r.json();
  if (!rows.length) throw new Error(`owned_file uuid=${fileUuid} not found`);
  return rows[0]._text_id;
}

async function promoteToDefaultListing(scene, modelRefs, shotRefs, spokeRefs) {
  const sceneRow = await lookupSceneByID(scene.scene_id);
  const modelTextId = await lookupOwnedFileTextId(modelRefs.file_id);
  const shotTextId = shotRefs ? await lookupOwnedFileTextId(shotRefs.file_id) : null;
  const spokeTextId = spokeRefs ? await lookupOwnedFileTextId(spokeRefs.file_id) : null;
  const sid = generateSid();
  const slug = `${sid}-${slugify(scene.name || SCENE_NAME)}`;
  const row = {
    scene_listing_sid: sid,
    slug,
    name: sceneRow.name ?? SCENE_NAME,
    description: sceneRow.description ?? SCENE_DESCRIPTION,
    state: "active",
    tags: { tags: ["default"] },
    attributions: sceneRow.attributions ?? null,
    order: 0,
    scene_id: sceneRow._text_id,
    model_owned_file_id: modelTextId,
    screenshot_owned_file_id: shotTextId,
    scene_owned_file_id: spokeTextId,
    inserted_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const r = await ret("/api/postgrest/scene_listings", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error(`POST postgrest/scene_listings ${r.status}: ${await r.text()}`);
  log(`scene_listing created: sid=${sid} (kind=default via tags)`);
}

async function seedAppConfig() {
  // Reticulum's POST /api/v1/app_configs runs the body through AppConfig.collapse,
  // which flattens nested keys to pipe-separated form (`images|logo`). Send a
  // nested object — colon-separated flat keys are stored verbatim and never
  // read by the client.
  // The Hubs frontend reads APP_CONFIG.images.logo (not app_logo) — see
  // hubs/src/utils/configs.js: configs.image("logo").
  //
  // Logo handling: a leaf value of {file_id, meta:{access_token, promotion_token}}
  // tells Reticulum to promote the uploaded file to an OwnedFile and serve it
  // at /files/<uuid>.<ext> without requiring the access_token query param.
  // A leaf value of a plain URL string is stored as-is, but for that to work
  // the URL must be publicly accessible (e.g., a CDN URL).
  const cfg = {};

  const images = {};
  const uploadAsAppConfigImage = async (buf, filename, contentType) => {
    const refs = await uploadMedia(buf, filename, contentType, {
      withPromotionToken: true,
    });
    return {
      file_id: refs.file_id,
      meta: {
        access_token: refs.access_token,
        promotion_token: refs.promotion_token,
      },
    };
  };

  if (APP_LOGO_URL) {
    images.logo = APP_LOGO_URL;
  } else if (existsSync(DEFAULT_LOGO_PATH)) {
    images.logo = await uploadAsAppConfigImage(
      readFileSync(DEFAULT_LOGO_PATH),
      "logo.png",
      "image/png"
    );
  }

  // Home page hero (configs.image("home_background")). Independent of the
  // scene preview — generic Hubs-style render that says "this is what Hubs
  // looks like" without claiming to be the current default scene.
  if (APP_HOME_BACKGROUND_URL) {
    images.home_background = APP_HOME_BACKGROUND_URL;
  } else if (existsSync(DEFAULT_HOME_BG_PATH)) {
    images.home_background = await uploadAsAppConfigImage(
      readFileSync(DEFAULT_HOME_BG_PATH),
      "home_background.png",
      "image/png"
    );
  }

  if (Object.keys(images).length > 0) cfg.images = images;
  if (APP_NAME) cfg.translations = { en: { "app-name": APP_NAME } };
  if (Object.keys(cfg).length === 0) return;
  const r = await ret("/api/v1/app_configs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(cfg),
  });
  if (!r.ok) {
    console.warn(`[seed] app_configs POST ${r.status}: ${await r.text()}`);
    return;
  }
  const kind = (v) => (v ? (typeof v === "string" ? "url" : "uploaded") : "no");
  log(
    `app_configs seeded (logo=${kind(images.logo)}, home_background=${kind(images.home_background)}, app-name=${APP_NAME ? `"${APP_NAME}"` : "no"})`
  );
}

// Reticulum's Sids module uses 7-char base32 lowercase. Approximate it.
function generateSid() {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < 7; i++) {
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return s;
}

function slugify(s) {
  return (
    String(s)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "scene"
  );
}

async function main() {
  await waitForReady();
  ADMIN_TOKEN = await mintToken();
  log(`auth: token acquired (${ADMIN_TOKEN.length} chars)`);
  if (await alreadySeeded()) return;

  const model = await loadAsset(SCENE_GLB_URL, DEFAULT_GLB_PATH, "model/gltf-binary");
  log(`model source: ${model.source} (${model.buf.length} bytes)`);
  log(`uploading model...`);
  const modelRefs = await uploadMedia(model.buf, "scene.glb", "model/gltf-binary");

  // Reticulum's `scenes.screenshot_owned_file_id` column is NOT NULL at the
  // DB level, even though the elixir changeset uses maybe_put_assoc. The
  // screenshot is therefore mandatory.
  const shot = await tryLoadAsset(SCENE_SCREENSHOT_URL, DEFAULT_SHOT_PATH, "image/png");
  if (!shot) {
    throw new Error(
      "Scene screenshot is required by Reticulum's DB schema but none was provided.\n" +
        "Provide one of:\n" +
        `  - a file at ${DEFAULT_SHOT_PATH}\n` +
        "  - the SCENE_SCREENSHOT_URL env var pointing at a public PNG/JPG."
    );
  }
  log(`screenshot source: ${shot.source} (${shot.buf.length} bytes)`);
  log(`uploading screenshot...`);
  const shotRefs = await uploadMedia(shot.buf, "scene.png", shot.contentType);

  // Spoke project file is optional but recommended: it lets admins re-edit the
  // scene via Spoke ("Open in Spoke" link in the admin UI).
  let spokeRefs = null;
  const spoke = await tryLoadAsset(
    SCENE_SPOKE_URL,
    DEFAULT_SPOKE_PATH,
    "application/vnd.spoke.scene"
  );
  if (spoke) {
    log(`spoke project source: ${spoke.source} (${spoke.buf.length} bytes)`);
    log(`uploading spoke project...`);
    spokeRefs = await uploadMedia(spoke.buf, "scene.spoke", "application/vnd.spoke.scene");
  }

  const scene = await createScene(modelRefs, shotRefs, spokeRefs);
  await promoteToDefaultListing(scene, modelRefs, shotRefs, spokeRefs);
  await seedAppConfig();
  log("done");
}

main().catch((err) => {
  console.error("[seed] fatal:", err.message ?? err);
  process.exit(1);
});
