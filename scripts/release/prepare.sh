#!/usr/bin/env bash
# Run only in a private, newly materialized checkout.
set -euo pipefail
pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy --prefer-offline
chmod 644 packages/happy-agent/bin/happy-control.mjs # pnpm marks workspace bins executable
SKIP_HAPPY_WIRE_BUILD=1 node scripts/postinstall.cjs
node patches/verify.cjs all
pnpm --filter @slopus/happy-wire run build
if [[ $1 == android || $1 == ios || $1 == testflight ]]; then
    node node_modules/@shopify/react-native-skia/scripts/install-libs.js
    sodium=node_modules/@more-tech/react-native-libsodium/libsodium
    tar -xzf "$sodium/build.tgz" -C "$sodium"
    test -d "$sodium/build"
fi
cd packages/happy-app
pnpm exec setup-skia-web public
pnpm exec tsx sources/scripts/parseChangelog.ts
git diff --exit-code --quiet -- sources/changelog/changelog.json public/canvaskit.wasm
pnpm typecheck
