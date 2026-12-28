#!/usr/bin/env bash
# Only the managed WSL checkout has verified dependencies before this step.
set -euo pipefail
if [[ ${2:-install} != prepared ]]; then
  pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy --prefer-offline
  SKIP_HAPPY_WIRE_BUILD=1 node scripts/postinstall.cjs
fi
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
