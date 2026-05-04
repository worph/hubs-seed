# hubs-seed

Idempotent default-content seeder for self-hosted [Hubs](https://github.com/Hubs-Foundation) (Reticulum) deployments.

A fresh Hubs install ships with no default scene, no logo, and no app name — clicking "Create Room" lands users in an empty void. `hubs-seed` runs once after `docker compose up`, uploads a sane default scene, promotes it to be picked by `Hub.create`, and sets the app logo + name. Re-runs are no-ops.

Latest tag: **`ghcr.io/worph/hubs-seed:1.0.0`**.

## What you get out of the box

The image bundles a CC0 default — Quaternius's *Outdoor Market* (~1.2 MB GLB, open-air plaza). Override any of it via env vars; everything is optional.

## Quick start

```bash
docker run --rm \
  --network <hubs-stack-network> \
  -v /path/to/secrets.env:/secrets.env:ro \
  -e SECRETS_ENV_FILE=/secrets.env \
  -e RET_INTERNAL_URL=https://hubs-reticulum:4000 \
  -e RET_PUBLIC_URL=https://hubs.example.com \
  -e APP_EMAIL=admin@example.com \
  ghcr.io/worph/hubs-seed:1.0.0
```

That's the whole bootstrap on a "turkey-style" Reticulum deployment (the standard `Hubs-Foundation/reticulum` image with `TURKEY_MODE=1`).

## How it works

1. Polls `RET_INTERNAL_URL/health` until 200.
2. Mints a Guardian admin JWT using one of three auth sources (see below).
3. Idempotency probe — `GET /api/v1/media/search?source=scene_listings&filter=default`. If any entry exists, exits 0.
4. Uploads scene `.glb` + screenshot to `POST /api/v1/media`.
5. `POST /api/v1/scenes` (creates the Scene with the uploaded files).
6. INSERTs the SceneListing row via `/api/postgrest/scene_listings` with `tags={"tags":["default"]}` — that's the same query `Hub.create` uses to pick a default.
7. Uploads the bundled `logo.png` and writes `images.logo` + `translations.en.app-name` to `/api/v1/app_configs`.

## Auth: three ways to provide a token

Pick whichever fits your wiring. Tried in this order:

1. **`ADMIN_TOKEN`** — pre-minted Guardian JWT. Use this if you have your own minting flow.
2. **`DASHBOARD_ACCESS_KEY`** + **`APP_EMAIL`** — calls `POST /api-internal/v1/make_auth_token_for_email` (gated by `dashboard_access_key` in `config.toml`, only enabled when Reticulum runs with `TURKEY_MODE=1`).
3. **`DASHBOARD_ACCESS_KEY_FILE`** — same as above but read the key from a file path.
4. **`SECRETS_ENV_FILE`** — same as above but parse the key out of a Reticulum-style `secrets.env` (looks for `DASHBOARD_ACCESS_KEY=` or `turkeyCfg_DASHBOARD_ACCESS_KEY=`).

Mode 4 is the easiest in a Yundera/CasaOS `post-install-cmd`: bind-mount the existing `secrets.env` and you're done.

## Environment

| Var | Required | Default | Notes |
|---|---|---|---|
| `RET_INTERNAL_URL` | no | `https://hubs-reticulum:4000` | Container-network reticulum URL. TLS verification is disabled (self-signed). |
| `RET_PUBLIC_URL` | no | (none) | Public base URL. Used to rewrite the `images.logo` URL we store in `app_configs` so the browser can fetch it; fall back to the upload's reported origin. |
| `APP_EMAIL` | conditional | — | Required for token-mint modes (everything except `ADMIN_TOKEN`). Must match Reticulum's `admin_email`. |
| `ADMIN_TOKEN` | one of | — | Pre-minted Guardian JWT. |
| `DASHBOARD_ACCESS_KEY` | one of | — | Direct value of Reticulum's dashboard key. |
| `DASHBOARD_ACCESS_KEY_FILE` | one of | — | Path to a file containing the key. |
| `SECRETS_ENV_FILE` | one of | — | Path to a `secrets.env`-style file. |
| `SCENE_GLB_URL` | no | bundled `assets/scene.glb` | Override the default scene model. |
| `SCENE_SCREENSHOT_URL` | conditional | bundled `assets/scene.png` (if present) | Reticulum's DB schema requires a screenshot. Either set this env var or bundle `assets/scene.png`; otherwise the seeder errors out before creating the scene. |
| `SCENE_SPOKE_URL` | no | bundled `assets/scene.spoke` (if present) | Override the Spoke project file. Optional — recommended so admins can re-edit the scene. |
| `SCENE_NAME` | no | `World Lounge` | |
| `SCENE_DESCRIPTION` | no | "A relaxed lounge to gather in..." | |
| `SCENE_ATTRIBUTIONS` | no | `""` | Free-text shown in scene metadata. |
| `APP_LOGO_URL` | no | bundled `assets/logo.png` | Override the app logo. |
| `APP_HOME_BACKGROUND_URL` | no | bundled `assets/home_background.png` | Override the home-page hero image. |
| `APP_NAME` | no | `Hubs` | Sets `translations.en.app-name`. |

## Idempotency

The probe (`scene_listings?filter=default`) is the safety check. Once an admin has customized the default scene, `hubs-seed` will never overwrite it.

## Bundled assets

Under `assets/`:
- `scene.glb` — Default 3D scene (currently *World Lounge*, a Spoke export).
- `scene.spoke` — Spoke project file. Admins can re-open this in Spoke to edit the scene.
- `scene.png` — Optional preview thumbnail for the scene listing. If absent, the listing has no thumbnail.
- `logo.png` — Default app logo.
- `home_background.png` — Hero image on the landing page (separate from the scene preview).

See `assets/ATTRIBUTION.md` for licensing details.

## License

MIT
