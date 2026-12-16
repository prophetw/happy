#!/usr/bin/env bash
# Exercise real lockfile contents without touching the caller's installation.
set -euo pipefail
umask 077
root=$(git rev-parse --show-toplevel)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q --single-branch --no-hardlinks "$root" "$tmp/src"
cd "$tmp/src"
export COREPACK_NPM_REGISTRY=https://registry.npmmirror.com npm_config_registry=https://registry.npmmirror.com
pnpm install --frozen-lockfile --offline --ignore-scripts --package-import-method=copy
must_reject_patch() {
    if node patches/verify.cjs all 2>"$tmp/error"; then
        echo 'unexpectedly accepted incomplete dependency' >&2
        exit 1
    fi
    grep -Fq "$1" "$tmp/error" || { cat "$tmp/error" >&2; exit 1; }
}
must_reject_patch 'Missing or changed patch'
for pass in 1 2; do
    SKIP_HAPPY_WIRE_BUILD=1 node scripts/postinstall.cjs
    node patches/verify.cjs all
done
printf '\n// changed\n' >> node_modules/@shopify/flash-list/dist/recyclerview/utils/measureLayout.web.js
must_reject_patch 'Missing or changed patch @shopify/flash-list'
mv node_modules/expo-camera/ios/CameraViewModule.swift "$tmp/removed"
must_reject_patch 'ENOENT'
echo 'Frozen install, repeat patch and rejection checks passed'
