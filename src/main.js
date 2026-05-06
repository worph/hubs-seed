// Dispatcher. Two subcommands:
//   bootstrap — generate secrets + write .env + perms.key.pem + config template
//   seed      — wait for reticulum /health, mint admin token, upload default scene
//
// Run from a Yundera AppStore install:
//   docker run --rm \
//     -v /DATA/AppData/hubs:/data/hubs \
//     -v /DATA/AppData/casaos/apps/hubs:/data/compose \
//     -e APP_DOMAIN -e APP_PUBLIC_IP_DASH -e APP_PUBLIC_IPV4 \
//     -e APP_EMAIL -e PUID -e PGID \
//     ghcr.io/worph/hubs-seed:2.0.0 bootstrap
//
//   docker run --rm \
//     --network hubs-net \
//     -v /DATA/AppData/casaos/apps/hubs/.env:/secrets.env:ro \
//     -e SECRETS_ENV_FILE=/secrets.env \
//     -e RET_INTERNAL_URL=https://hubs-reticulum:4000 \
//     -e APP_EMAIL=$APP_EMAIL \
//     ghcr.io/worph/hubs-seed:2.0.0 seed

const cmd = process.argv[2];

if (cmd === "bootstrap") {
  await import("./bootstrap.js");
} else if (cmd === "seed" || cmd === undefined) {
  // Default to seed when no arg is given so older docker-compose `post-install-cmd`
  // entries that don't pass an argument still work after upgrading the image.
  await import("./seed.js");
} else {
  console.error(`Unknown subcommand: ${cmd}`);
  console.error("Usage: hubs-seed (bootstrap|seed)");
  process.exit(2);
}
