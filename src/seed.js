import { Buffer } from "node:buffer";

const env = (k, fallback) => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required env var: ${k}`);
  }
  return v;
};

const RET_INTERNAL = env("RET_INTERNAL_URL", "https://hubs-reticulum:4000");
const ADMIN_TOKEN = env("ADMIN_TOKEN");

const SCENE_GLB_URL = env("SCENE_GLB_URL");
const SCENE_SCREENSHOT_URL = env("SCENE_SCREENSHOT_URL");
const SCENE_NAME = env("SCENE_NAME", "Default Scene");
const SCENE_DESCRIPTION = env("SCENE_DESCRIPTION", "");
const SCENE_ATTRIBUTIONS = env("SCENE_ATTRIBUTIONS", "");
const APP_LOGO_URL = env("APP_LOGO_URL", "");
const APP_NAME = env("APP_NAME", "");

const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 5 * 60_000;

// Reticulum's internal cert is self-signed.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const log = (...a) => console.log("[seed]", ...a);

const ret = (path, init = {}) =>
  fetch(`${RET_INTERNAL}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      ...(init.headers ?? {}),
    },
  });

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

async function fetchAsset(url, expectedTypePrefix) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`GET ${url} ${r.status}`);
  const ct = r.headers.get("content-type") || "application/octet-stream";
  if (expectedTypePrefix && !ct.startsWith(expectedTypePrefix) && !ct.startsWith("application/octet-stream")) {
    log(`warn: ${url} content-type ${ct}, expected ${expectedTypePrefix}*`);
  }
  return { buf: Buffer.from(await r.arrayBuffer()), contentType: ct };
}

async function uploadMedia(buf, filename, contentType) {
  // Don't set promotion_mode=with_token: the scene-create path calls
  // Storage.promote_optional with a 2-tuple (id, key) and passes nil as the
  // promotion_token, so files uploaded with a promotion_token can't be promoted
  // through that path.
  const form = new FormData();
  const blob = new Blob([buf], { type: contentType });
  form.append("media", blob, filename);
  const r = await ret("/api/v1/media", { method: "POST", body: form });
  if (!r.ok) throw new Error(`POST /media ${r.status}: ${await r.text()}`);
  const body = await r.json();
  return {
    file_id: body.file_id,
    access_token: body.meta?.access_token,
  };
}

async function createScene(modelRefs, screenshotRefs) {
  const payload = {
    scene: {
      name: SCENE_NAME,
      description: SCENE_DESCRIPTION,
      attributions: SCENE_ATTRIBUTIONS
        ? { extras: SCENE_ATTRIBUTIONS, content: [] }
        : undefined,
      model_file_id: modelRefs.file_id,
      model_file_token: modelRefs.access_token,
      screenshot_file_id: screenshotRefs.file_id,
      screenshot_file_token: screenshotRefs.access_token,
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
  // `_text_id` / `_<col>_id` prefix. We select those and treat them as opaque
  // strings, which postgrest accepts back transparently.
  const r = await ret(
    `/api/postgrest/scenes?scene_sid=eq.${encodeURIComponent(sceneSid)}&select=_text_id,name,description,attributions,model_owned_file_id,screenshot_owned_file_id,scene_owned_file_id`
  );
  if (!r.ok) throw new Error(`GET postgrest/scenes ${r.status}: ${await r.text()}`);
  // PostgREST returns bigints as JSON numbers (precision-lossy). Re-parse
  // with bigint-as-string to be safe even though we don't use the bigint
  // columns we didn't select; the _text_id is already a string.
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

async function promoteToDefaultListing(scene, modelRefs, shotRefs) {
  const sceneRow = await lookupSceneByID(scene.scene_id);
  const modelTextId = await lookupOwnedFileTextId(modelRefs.file_id);
  const shotTextId = await lookupOwnedFileTextId(shotRefs.file_id);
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
    scene_owned_file_id: null,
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
  const cfg = {};
  if (APP_LOGO_URL) cfg.images = { logo: APP_LOGO_URL };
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
  log("app_configs seeded");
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
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "scene";
}

async function main() {
  await waitForReady();
  if (await alreadySeeded()) return;

  log(`fetching model: ${SCENE_GLB_URL}`);
  const model = await fetchAsset(SCENE_GLB_URL, "model/");
  log(`fetching screenshot: ${SCENE_SCREENSHOT_URL}`);
  const shot = await fetchAsset(SCENE_SCREENSHOT_URL, "image/");

  log(`uploading model (${model.buf.length} bytes)...`);
  const modelRefs = await uploadMedia(model.buf, "scene.glb", "model/gltf-binary");
  log(`model file_id=${modelRefs.file_id}`);

  log(`uploading screenshot (${shot.buf.length} bytes)...`);
  const shotRefs = await uploadMedia(shot.buf, "scene.png", shot.contentType);
  log(`screenshot file_id=${shotRefs.file_id}`);

  const scene = await createScene(modelRefs, shotRefs);
  await promoteToDefaultListing(scene, modelRefs, shotRefs);
  await seedAppConfig();
  log("done");
}

main().catch((err) => {
  console.error("[seed] fatal:", err.message ?? err);
  process.exit(1);
});
