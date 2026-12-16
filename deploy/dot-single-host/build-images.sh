#!/usr/bin/env bash
set -euo pipefail
umask 022
cd "$(dirname "$0")/../.."
source_dir=$PWD
revision=$(git rev-parse HEAD)
image_tag=${1:-${revision:0:12}}
target=${2:-all}
case "$target" in all|runtime|relay|web) ;; *) echo 'Usage: build-images.sh [tag] [all|runtime|relay|web]' >&2; exit 2 ;; esac
[[ $(uname -s):$(uname -m) == Linux:x86_64 ]] || { echo 'Build requires Linux x86_64' >&2; exit 2; }

# Reuse the verified pnpm store. The image gets a private copy of only the
# reachable packages so patching/chmod can never mutate that store.
reserve=${DOT_STORAGE_RESERVE_MIB:-4096}
[[ $reserve =~ ^[1-9][0-9]{0,6}$ ]] || { echo 'Invalid DOT_STORAGE_RESERVE_MIB' >&2; exit 2; }
budget=4096
if [[ $target == web ]]; then budget=1024; fi
parent="$HOME/.local/state/happy-dot-builds"
collector="$source_dir/deploy/dot-single-host/stage-lifecycle.py"
python3 -I -B "$collector" sweep
available=$(df -Pm -- "$parent" | awk 'END{print $4}')
(( available >= reserve + budget )) || { echo "Insufficient staging space ($available MiB available, $budget + $reserve required)" >&2; exit 1; }
stage=
for slot in {1..4}; do
    exec 9<>"$parent/$slot.lock"
    flock -n 9 || continue
    [[ ! -e "$parent/$slot.json" ]] || continue
    stage=$(python3 -I -B "$collector" start "$slot")
    break
done
[[ -n $stage ]] || { echo "Review retained build slots in $parent" >&2; exit 1; }
remove_stage() {
    python3 -I -B "$collector" finish "$slot" "$@"
}
trap remove_stage EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
deploy_dir=$source_dir/deploy/dot-single-host
registry=https://registry.npmmirror.com
export NPM_CONFIG_REGISTRY=$registry
export COREPACK_NPM_REGISTRY=$registry
export NO_UPDATE_NOTIFIER=1

build() {
    printf '**\n!%s/\n!%s/**\n' "$1" "$1" > "$stage/.dockerignore"
    docker build --platform linux/amd64 --pull=false --target "$1" --build-arg "HAPPY_REVISION=$revision" \
        --file "$deploy_dir/Dockerfile" --tag "happy-dot-$1:$image_tag" "$stage"
}

if [[ $target == all || $target == runtime || $target == relay ]]; then
    filters=()
    if [[ $target != relay ]]; then filters+=(--filter happy... --filter happy-agent...); fi
    if [[ $target != runtime ]]; then filters+=(--filter happy-server...); fi
    pnpm --filter @slopus/happy-wire build
    mkdir "$stage/deps"
    cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$stage/deps/"
    for package in happy-cli happy-agent happy-wire happy-server; do
        mkdir -p "$stage/deps/packages/$package"
        cp "packages/$package/package.json" "$stage/deps/packages/$package/"
    done
    printf 'registry=%s\nnode-linker=isolated\nshamefully-hoist=false\nhoist=false\n' "$registry" > "$stage/deps/.npmrc"
    (
        cd "$stage/deps"
        pnpm install --frozen-lockfile --prod --ignore-scripts --package-import-method=auto --verify-store-integrity "${filters[@]}"
    )
fi

if [[ $target == all || $target == runtime ]]; then
    pnpm --filter happy build
    mkdir -p "$stage/runtime/dot-single-host" "$stage/runtime/codex" "$stage/codex-download"
    node "$deploy_dir/stage-dependencies.mjs" "$stage/deps" "$stage/runtime" happy-cli happy-agent happy-wire
    cp "$deploy_dir/runtime.mjs" "$deploy_dir/model-catalog.mjs" "$stage/runtime/dot-single-host/"
    cp -a packages/happy-agent/{dist,bin,skills} "$stage/runtime/packages/happy-agent/"
    cp -a packages/happy-wire/dist "$stage/runtime/packages/happy-wire/"
    cp -a packages/happy-cli/{dist,bin,scripts} "$stage/runtime/packages/happy-cli/"
    mkdir -p "$stage/runtime/packages/happy-cli/tools/archives"
    cp packages/happy-cli/tools/archives/{*-x64-linux.tar.gz,*-LICENSE} "$stage/runtime/packages/happy-cli/tools/archives/"
    node "$stage/runtime/packages/happy-cli/scripts/unpack-tools.cjs"
    npm pack --quiet --pack-destination "$stage/codex-download" '@openai/codex@0.173.0-linux-x64'
    codex_archive=$stage/codex-download/openai-codex-0.173.0-linux-x64.tgz
    codex_integrity=$(openssl dgst -sha512 -binary "$codex_archive" | openssl base64 -A)
    [[ $codex_integrity == '1iXZmfXdp3fWRIAeqrExaXVubw695SpJS/HEMM7dfwTVkUdbGK1fVLkQIFT68HNwOAUkHZpvjEDargiRzNfBAg==' ]]
    tar -xzf "$codex_archive" -C "$stage/runtime/codex" --strip-components=3 package/vendor/x86_64-unknown-linux-musl
    remove_stage codex-download
    chmod -R a+rX "$stage/runtime"
    build runtime
    remove_stage runtime
fi

if [[ $target == all || $target == relay ]]; then
    pnpm --filter happy-server generate
    node "$deploy_dir/stage-dependencies.mjs" "$stage/deps" "$stage/relay" happy-server happy-wire
    cp -a packages/happy-wire/dist "$stage/relay/packages/happy-wire/"
    cp -a packages/happy-server/prisma "$stage/relay/packages/happy-server/"
    mkdir "$stage/relay/patches"
    cp patches/fix-pglite-prisma-bytes.cjs "$stage/relay/patches/"
    node "$stage/relay/patches/fix-pglite-prisma-bytes.cjs"
    node patches/verify.cjs relay "$stage/relay"
    prisma_source=$(cd packages/happy-server && node -p "require.resolve('.prisma/client/package.json')")
    prisma_target=$(realpath "$stage/relay/packages/happy-server/node_modules/@prisma/client/../..")
    mkdir -p "$prisma_target/.prisma"
    cp -a "$(dirname "$prisma_source")" "$prisma_target/.prisma/client"
    pnpm exec esbuild packages/happy-server/sources/standalone.ts --bundle --platform=node --target=node22 --packages=external \
        --format=esm --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" \
        --outfile="$stage/relay/packages/happy-server/standalone.mjs"
    chmod -R a+rX "$stage/relay"
    build relay
    remove_stage relay
fi

if [[ $target == all || $target == web ]]; then
    if [[ -n ${HAPPY_DOT_WEB_EXPORT:-} ]]; then
        cp -a "$HAPPY_DOT_WEB_EXPORT" "$stage/web"
    else
        TMPDIR="$stage" CI=1 EXPO_NO_DOTENV=1 EXPO_PUBLIC_DOT_SETUP=1 EXPO_PUBLIC_DISABLE_ANALYTICS=1 APP_ENV=production HAPPY_BUILD_COMMIT_SHA="$revision" \
            pnpm --filter happy-app exec expo export --platform web --output-dir "$stage/web"
    fi
    python3 -IB scripts/release/check-dot-web.py "$stage/web" "$revision"
    chmod -R a+rX "$stage/web"
    build web
fi
