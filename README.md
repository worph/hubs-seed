# hubs-seed

Idempotent default-content seeder for self-hosted [Hubs](https://github.com/Hubs-Foundation) (Reticulum) deployments.

Inserts a default scene + sets it up so "Create Room" lands users in something usable, and optionally seeds an app logo / app name. Designed to be invoked **once** from a post-install hook (Yundera/CasaOS `post-install-cmd`, Kubernetes `Job`, ad-hoc `docker run`, etc.) so a fresh Hubs install has working defaults out of the box. Re-runs are safe — it bails out if a default scene listing already exists.

## How it works

1. Polls `RET_INTERNAL_URL/health` until 200.
2. Probes `GET /api/v1/media/search?source=scene_listings&filter=default` — if any entries exist, exits 0 (already seeded).
3. `POST /api/v1/scenes` with the GLB + screenshot URLs (requires authenticated account).
4. `POST /api/v1/app_configs` with `images:app_logo` and `translations:en:app-name` (requires admin account).

## Token

`hubs-seed` does NOT mint tokens itself. It expects a Reticulum Guardian JWT in `ADMIN_TOKEN`. The cleanest way to mint one — assuming the Hubs stack was started with `TURKEY_MODE=1` (the default for self-hosted "turkey"-style deployments) — is the internal endpoint Reticulum already exposes for this purpose:

```bash
TOKEN=$(curl -sk -X POST \
  -H "x-ret-dashboard-access-key: $DASHBOARD_ACCESS_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@example.com"}' \
  "https://hubs.example.com/api-internal/v1/make_auth_token_for_email")
```

- `DASHBOARD_ACCESS_KEY` is the value of `[ret."Elixir.RetWeb.Plugs.DashboardHeaderAuthorization"] dashboard_access_key` in Reticulum's `config.toml` (typically loaded from `secrets.env`).
- The `email` field MUST match `[ret."Elixir.Ret.Account"] admin_email`, otherwise the resulting account is created without `is_admin: true` and `POST /api/v1/app_configs` will return 401. Scene seeding still works for non-admin accounts.
- The endpoint goes through the running Reticulum process, so it uses the live DB connection pool — no need for `bin/ret rpc` (which requires distributed Erlang) or `bin/ret eval` (which spins up a fresh Repo).

## Usage

```bash
docker run --rm \
  --network <hubs-stack-network> \
  -e RET_INTERNAL_URL=https://hubs-reticulum:4000 \
  -e ADMIN_TOKEN="$TOKEN" \
  -e SCENE_GLB_URL=https://cdn.example.com/default-scene/scene.glb \
  -e SCENE_SCREENSHOT_URL=https://cdn.example.com/default-scene/scene.jpg \
  -e SCENE_NAME="Outdoor Market" \
  -e SCENE_ATTRIBUTIONS="Quaternius (CC0)" \
  -e APP_LOGO_URL=https://cdn.example.com/branding/logo.png \
  -e APP_NAME="My Hubs" \
  ghcr.io/worph/hubs-seed:0.1.0
```

## Environment

| Var | Required | Default | Notes |
|---|---|---|---|
| `RET_INTERNAL_URL` | no | `https://hubs-reticulum:4000` | Container-network reticulum URL. TLS verification is disabled (self-signed). |
| `ADMIN_TOKEN` | **yes** | — | Reticulum Guardian JWT. See "Token" above. |
| `SCENE_GLB_URL` | yes | — | Public URL of the default scene's `.glb`. |
| `SCENE_SCREENSHOT_URL` | yes | — | Public URL of the scene preview image (PNG/JPG). |
| `SCENE_NAME` | no | `Default Scene` | |
| `SCENE_DESCRIPTION` | no | `""` | |
| `SCENE_ATTRIBUTIONS` | no | `""` | Free-text attribution shown in scene metadata. Use for CC-BY content. |
| `APP_LOGO_URL` | no | `""` | If empty, logo seeding is skipped. |
| `APP_NAME` | no | `""` | If empty, app-name seeding is skipped. |

## Idempotency

The probe (`scene_listings?filter=default`) is the safety check. Once an admin has customized the default scene, `hubs-seed` will never overwrite it.

## License

MIT
