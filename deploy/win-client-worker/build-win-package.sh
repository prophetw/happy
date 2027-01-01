#!/usr/bin/env bash
set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
HAPPY_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
TESTLOOP_ROOT="${TESTLOOP_ROOT:-/home/dev/code/testLoop}"
OUTPUT_DIR="$HAPPY_ROOT/.e2e-artifacts/win-client-worker"
DEFAULT_RELAY_URL="${HAPPY_WIN_DEFAULT_RELAY_URL-https://szsp.suitbim.com.cn:7100/home-relay/}"
DEFAULT_ORIGIN="${HAPPY_WIN_DEFAULT_ORIGIN:-}"
ANDROID_APK_URL="${HAPPY_WIN_ANDROID_APK_URL:-}"
IOS_TESTFLIGHT_URL="${HAPPY_WIN_IOS_TESTFLIGHT_URL:-}"
BUNDLE_WIN_NODE="${HAPPY_WIN_BUNDLE_WIN_NODE:-1}"
BUNDLE_WIN_CODEX="${HAPPY_WIN_BUNDLE_WIN_CODEX:-1}"
BUNDLE_WIN_DESKTOP="${HAPPY_WIN_BUNDLE_WIN_DESKTOP:-1}"
WSL_RUNTIME_URL="${HAPPY_WIN_WSL_RUNTIME_URL:-}"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --default-relay)
            DEFAULT_RELAY_URL="$2"
            DEFAULT_ORIGIN=""
            shift 2
            ;;
        --default-origin)
            DEFAULT_ORIGIN="$2"
            DEFAULT_RELAY_URL=""
            shift 2
            ;;
        --android-apk-url)
            ANDROID_APK_URL="$2"
            shift 2
            ;;
        --ios-testflight-url)
            IOS_TESTFLIGHT_URL="$2"
            shift 2
            ;;
        --no-win-node)
            BUNDLE_WIN_NODE=0
            shift
            ;;
        --no-win-codex)
            BUNDLE_WIN_CODEX=0
            shift
            ;;
        --no-win-desktop)
            BUNDLE_WIN_DESKTOP=0
            shift
            ;;
        --wsl-runtime-url)
            WSL_RUNTIME_URL="$2"
            shift 2
            ;;
        --output-dir)
            OUTPUT_DIR="$2"
            shift 2
            ;;
        *)
            OUTPUT_DIR="$1"
            shift
            ;;
    esac
done

[[ $(uname -s):$(uname -m) == Linux:x86_64 ]] || { echo 'Build requires Linux x86_64' >&2; exit 2; }

HAPPY_SHA="$(git -C "$HAPPY_ROOT" rev-parse HEAD)"
[[ ${HAPPY_RELEASE_SOURCE:-} == "$HAPPY_SHA" && -z ${HAPPY_WIN_WEB_EXPORT:-} ]] || {
    echo 'Use scripts/happy-release windows build. Prebuilt Web input is disabled.' >&2; exit 2;
}
node "$HAPPY_ROOT/patches/verify.cjs" app
HAPPY_SHORT="${HAPPY_SHA:0:12}"
TESTLOOP_SHA="unknown"
if [[ -e "$TESTLOOP_ROOT/.git" ]]; then
    TESTLOOP_SHA="$(git -C "$TESTLOOP_ROOT" rev-parse HEAD)"
fi
[[ "$(git -C "$HAPPY_ROOT" rev-parse --is-shallow-repository)" == false ]] || {
    echo 'Windows build numbers require full Git history' >&2; exit 2;
}
BUILD_NUMBER="$(git -C "$HAPPY_ROOT" rev-list --count "$HAPPY_SHA")"
VERSION="0.5.0-win-native+${HAPPY_SHORT}"
PKG_NAME="happy-client-worker-${VERSION}-win-x64"
WSL_COMPONENT_NAME="happy-worker-wsl2-runtime-${VERSION}-linux-x64.tar.gz"

REGISTRY="https://registry.npmmirror.com"
export NPM_CONFIG_REGISTRY="$REGISTRY"
export COREPACK_NPM_REGISTRY="$REGISTRY"
export NO_UPDATE_NOTIFIER=1

NODE_BIN="$(realpath "$(command -v node)")"
NODE_VER="$("$NODE_BIN" -v)"
WIN_NODE_VER="v22.22.0"
WIN_NODE_ZIP_SHA256="c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a"
WIN_NODE_MIRROR="https://mirrors.aliyun.com/nodejs-release/${WIN_NODE_VER}/node-${WIN_NODE_VER}-win-x64.zip"
CODEX_LINUX_INTEGRITY="1iXZmfXdp3fWRIAeqrExaXVubw695SpJS/HEMM7dfwTVkUdbGK1fVLkQIFT68HNwOAUkHZpvjEDargiRzNfBAg=="
CODEX_WIN_INTEGRITY="17keDGye1/cshxAZrRfFaiJObm6WaEjzXw91Knp/l4G2RMQIsFSch35sG2Sz5YXFAkiFDV37KNrsU5rqkQ/w7g=="
CACHE_DIR="${HOME}/.cache/happy-win-pkg"
mkdir -p "$CACHE_DIR"

echo "[win-pkg] Happy SHA      : $HAPPY_SHA"
echo "[win-pkg] TestLoop SHA   : $TESTLOOP_SHA"
echo "[win-pkg] Package Version: $VERSION"
echo "[win-pkg] Bundled WinNode: $BUNDLE_WIN_NODE ($WIN_NODE_VER via mirrors.aliyun.com)"
echo "[win-pkg] Bundled WinCdx : $BUNDLE_WIN_CODEX (0.173.0-win32-x64 via npmmirror)"
echo "[win-pkg] Bundled Desktop: $BUNDLE_WIN_DESKTOP (HappyDesktop.exe via deploy/win-desktop)"
echo "[win-pkg] Bundled Linux  : $NODE_BIN ($NODE_VER, optional WSL2 mode)"
echo "[win-pkg] Default Relay  : ${DEFAULT_RELAY_URL:-${DEFAULT_ORIGIN:-<generic-empty>}}"
echo "[win-pkg] Output dir     : $OUTPUT_DIR"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cd "$HAPPY_ROOT"

echo "[win-pkg] 1/8 Building happy-wire, happy-agent, happy-cli in isolated stage..."
mkdir -p "$STAGE/build/packages"
cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$STAGE/build/"
for package in happy-wire happy-agent happy-cli; do
    mkdir -p "$STAGE/build/packages/$package"
    tar -cf - --exclude='node_modules' --exclude='dist' --exclude='tools/unpacked' -C "$HAPPY_ROOT/packages/$package" . \
        | tar -xf - -C "$STAGE/build/packages/$package"
done
printf 'registry=%s\n' "$REGISTRY" > "$STAGE/build/.npmrc"
(
    cd "$STAGE/build"
    pnpm install --frozen-lockfile --prefer-offline --ignore-scripts \
        --filter @slopus/happy-wire... --filter happy-agent... --filter happy...
    pnpm --filter @slopus/happy-wire build
    pnpm --filter happy-agent build
    pnpm --filter happy build
)

echo "[win-pkg] 2/8 Staging slim production dependencies..."
mkdir -p "$STAGE/deps"
cp package.json pnpm-lock.yaml pnpm-workspace.yaml "$STAGE/deps/"
for package in happy-cli happy-agent happy-wire; do
    mkdir -p "$STAGE/deps/packages/$package"
    cp "packages/$package/package.json" "$STAGE/deps/packages/$package/"
done
printf 'registry=%s\nnode-linker=isolated\nshamefully-hoist=false\nhoist=false\n' "$REGISTRY" > "$STAGE/deps/.npmrc"
(
    cd "$STAGE/deps"
    pnpm install --frozen-lockfile --prefer-offline --prod --ignore-scripts --package-import-method=copy \
        --filter happy... --filter happy-agent...
)

mkdir -p "$STAGE/pkg"

echo "[win-pkg] 3/8 Assembling zero-symlink Native Windows x64 Worker runtime tarball (worker-runtime-win-x64.tar.gz)..."
WIN_WORKER_DIR="$STAGE/worker-win"
mkdir -p "$WIN_WORKER_DIR"
node "$SCRIPT_DIR/stage-worker-deps.mjs" --mode=win-flat \
    "$STAGE/deps" "$WIN_WORKER_DIR" happy-cli happy-agent happy-wire

cp -a "$STAGE/build/packages/happy-agent/"{dist,bin,skills} "$WIN_WORKER_DIR/packages/happy-agent/"
cp -a "$STAGE/build/packages/happy-wire/dist" "$WIN_WORKER_DIR/packages/happy-wire/"
cp -a "$STAGE/build/packages/happy-cli/"{dist,bin,scripts} "$WIN_WORKER_DIR/packages/happy-cli/"

# Materialize workspace dependencies into worker-win/node_modules as real directories (zero symlinks)
mkdir -p "$WIN_WORKER_DIR/node_modules/@slopus/happy-wire" "$WIN_WORKER_DIR/node_modules/happy-agent"
cp "$WIN_WORKER_DIR/packages/happy-wire/package.json" "$WIN_WORKER_DIR/node_modules/@slopus/happy-wire/"
cp -a "$WIN_WORKER_DIR/packages/happy-wire/dist" "$WIN_WORKER_DIR/node_modules/@slopus/happy-wire/"
cp "$WIN_WORKER_DIR/packages/happy-agent/package.json" "$WIN_WORKER_DIR/node_modules/happy-agent/"
cp -a "$WIN_WORKER_DIR/packages/happy-agent/"{dist,bin,skills} "$WIN_WORKER_DIR/node_modules/happy-agent/"

# Pre-unpack Windows x64 CLI native helper tools (difft.exe, rg.exe, ripgrep.node)
mkdir -p "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked"
tar -xzf packages/happy-cli/tools/archives/difftastic-x64-win32.tar.gz -C "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked"
tar -xzf packages/happy-cli/tools/archives/ripgrep-x64-win32.tar.gz -C "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked"
cp packages/happy-cli/tools/archives/*-LICENSE "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked/"
test -s "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked/difft.exe"
test -s "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked/rg.exe"
test -s "$WIN_WORKER_DIR/packages/happy-cli/tools/unpacked/ripgrep.node"

# Build the embedded Host from the exact peer commit. Never copy a working
# directory, .env, local state, native Linux add-ons or links into the ZIP.
test "$TESTLOOP_SHA" != unknown
mkdir "$STAGE/testloop"
git -C "$TESTLOOP_ROOT" archive "$TESTLOOP_SHA" src package.json pnpm-lock.yaml tsconfig.json | tar xf - -C "$STAGE/testloop"
(
    cd "$STAGE/testloop"
    pnpm install --frozen-lockfile --ignore-scripts --prefer-offline
    pnpm exec tsc --noEmit -p tsconfig.json
)
# The host imports stopHostedDots internally but does not re-export it.
cat > "$STAGE/testloop/src/windows-entry.ts" <<'EOF'
export { runLocalHost } from './windows-dot-host.js';
export { stopHostedDots } from './assistant-dot-runtime.js';
EOF
# Share the host's common modules across its five gateways. Keep the entry paths stable.
entries=("testloop=$STAGE/testloop/src/windows-entry.ts")
for gw in assistant-hosted-host-read-gateway assistant-hosted-memory-gateway assistant-hosted-todo-gateway assistant-hosted-mcp-gateway assistant-hosted-tools-gateway; do
    entries+=("gateways/$gw=$STAGE/testloop/src/$gw.ts")
done
node_modules/.bin/esbuild "${entries[@]}" --bundle --platform=node --target=node22 --format=esm \
    --splitting --chunk-names='shared-[hash]' --minify-whitespace --out-extension:.js=.mjs \
    --banner:js='import {createRequire as makeRequire} from "node:module"; const require=makeRequire(import.meta.url), __filename=import.meta.filename, __dirname=import.meta.dirname;' \
    --outdir="$WIN_WORKER_DIR"
"$NODE_BIN" --input-type=module -e 'import {pathToFileURL} from "node:url"; const api=await import(pathToFileURL(process.argv[1])); for(const name of ["runLocalHost","stopHostedDots"]) if(typeof api[name]!=="function") throw Error("Missing Windows export: "+name)' "$WIN_WORKER_DIR/testloop.mjs"
for gw in "$WIN_WORKER_DIR"/gateways/*.mjs; do "$NODE_BIN" --check "$gw"; done
cp "$SCRIPT_DIR/worker/worker-bootstrap.mjs" "$WIN_WORKER_DIR/worker-bootstrap.mjs"
cp "$SCRIPT_DIR/worker/provider-runtime.mjs" "$WIN_WORKER_DIR/provider-runtime.mjs"
cp "$HAPPY_ROOT/deploy/dot-single-host/model-catalog.mjs" "$WIN_WORKER_DIR/model-catalog.mjs"

# Strict zero-symlink verification for native Windows extraction compatibility
WIN_SYMLINKS="$(find "$WIN_WORKER_DIR" -type l | wc -l)"
if [[ "$WIN_SYMLINKS" != "0" ]]; then
    echo "[win-pkg] ERROR: Found $WIN_SYMLINKS symlinks inside worker-win/ (breaks standard Windows ZIP extraction)!" >&2
    find "$WIN_WORKER_DIR" -type l | head -n 20 >&2
    exit 1
fi

python3 -B "$SCRIPT_DIR/trim-worker.py" "$WIN_WORKER_DIR"

# Smoke test zero-symlink worker-win imports cleanly
"$NODE_BIN" --check "$WIN_WORKER_DIR/worker-bootstrap.mjs"
"$NODE_BIN" --check "$WIN_WORKER_DIR/provider-runtime.mjs"
"$NODE_BIN" -e "
import('$WIN_WORKER_DIR/packages/happy-cli/dist/daemon/automationMain.mjs').then(async m => {
  if (typeof m.automationWorkerMain !== 'function' || typeof m.automationMetadataMain !== 'function') throw new Error('missing exports');
  const a = await import('$WIN_WORKER_DIR/packages/happy-agent/dist/automation/rest/index.mjs');
  if (typeof a.signWorkerRegistrationProof !== 'function') throw new Error('missing signWorkerRegistrationProof');
  console.log('WIN_FLAT_RUNTIME_IMPORT_OK');
});
"
SMOKE_HOME="$STAGE/cli-smoke-home"
mkdir -p "$SMOKE_HOME"
CLI_VER_OUT="$(env -u HAPPY_SERVER_URL -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN \
    HAPPY_HOME_DIR="$SMOKE_HOME" HOME="$SMOKE_HOME" \
    timeout 15 "$NODE_BIN" "$WIN_WORKER_DIR/packages/happy-cli/bin/happy.mjs" --version)"
printf '%s\n' "$CLI_VER_OUT"
grep -qE '^happy version: ' <<< "$CLI_VER_OUT"
if [[ -n "$(find "$SMOKE_HOME" -type f ! -path "$SMOKE_HOME/logs/*")" ]]; then
    echo "[win-pkg] ERROR: happy --version created unexpected auth/daemon state files in isolated home:" >&2
    find "$SMOKE_HOME" -type f ! -path "$SMOKE_HOME/logs/*" -ls >&2
    exit 1
fi
echo "[win-pkg] Native Windows worker uncompressed size: $(du -sh "$WIN_WORKER_DIR" | awk '{print $1}')"
tar -cf - -C "$WIN_WORKER_DIR" . | gzip -9n > "$STAGE/pkg/worker-runtime-win-x64.tar.gz"
ls -lh "$STAGE/pkg/worker-runtime-win-x64.tar.gz"

echo "[win-pkg] 4/8 Assembling optional Linux x64 Worker runtime tarball (WSL2 mode)..."
RUNTIME_DIR="$STAGE/runtime"
mkdir -p "$RUNTIME_DIR/node/bin" "$RUNTIME_DIR/codex"
cp "$NODE_BIN" "$RUNTIME_DIR/node/bin/node"
chmod 0755 "$RUNTIME_DIR/node/bin/node"

node "$SCRIPT_DIR/stage-worker-deps.mjs" --mode=linux-pnpm \
    "$STAGE/deps" "$RUNTIME_DIR" happy-cli happy-agent happy-wire

cp -a "$STAGE/build/packages/happy-agent/"{dist,bin,skills} "$RUNTIME_DIR/packages/happy-agent/"
cp -a "$STAGE/build/packages/happy-wire/dist" "$RUNTIME_DIR/packages/happy-wire/"
cp -a "$STAGE/build/packages/happy-cli/"{dist,bin,scripts} "$RUNTIME_DIR/packages/happy-cli/"
mkdir -p "$RUNTIME_DIR/packages/happy-cli/tools/archives"
cp packages/happy-cli/tools/archives/{*-x64-linux.tar.gz,*-LICENSE} "$RUNTIME_DIR/packages/happy-cli/tools/archives/"
node "$RUNTIME_DIR/packages/happy-cli/scripts/unpack-tools.cjs"
rm -rf "$RUNTIME_DIR/packages/happy-cli/tools/archives"

CODEX_LINUX_ARCHIVE="$CACHE_DIR/openai-codex-0.173.0-linux-x64.tgz"
if [[ ! -f "$CODEX_LINUX_ARCHIVE" ]] || [[ "$(openssl dgst -sha512 -binary "$CODEX_LINUX_ARCHIVE" | openssl base64 -A)" != "$CODEX_LINUX_INTEGRITY" ]]; then
    mkdir -p "$STAGE/codex-linux-dl"
    npm pack --quiet --pack-destination "$STAGE/codex-linux-dl" '@openai/codex@0.173.0-linux-x64'
    GOT_LINUX_INT="$(openssl dgst -sha512 -binary "$STAGE/codex-linux-dl/openai-codex-0.173.0-linux-x64.tgz" | openssl base64 -A)"
    if [[ "$GOT_LINUX_INT" != "$CODEX_LINUX_INTEGRITY" ]]; then
        echo "[win-pkg] Unexpected @openai/codex linux integrity: $GOT_LINUX_INT" >&2
        exit 1
    fi
    mv "$STAGE/codex-linux-dl/openai-codex-0.173.0-linux-x64.tgz" "$CODEX_LINUX_ARCHIVE"
fi
tar -xzf "$CODEX_LINUX_ARCHIVE" -C "$RUNTIME_DIR/codex" --strip-components=3 package/vendor/x86_64-unknown-linux-musl

cp "$SCRIPT_DIR/worker/worker-bootstrap.mjs" "$RUNTIME_DIR/worker-bootstrap.mjs"
cp "$SCRIPT_DIR/worker/provider-runtime.mjs" "$RUNTIME_DIR/provider-runtime.mjs"
cp "$HAPPY_ROOT/deploy/dot-single-host/model-catalog.mjs" "$RUNTIME_DIR/model-catalog.mjs"
chmod 0755 "$RUNTIME_DIR/worker-bootstrap.mjs"
chmod -R a+rX "$RUNTIME_DIR"

"$RUNTIME_DIR/node/bin/node" -e "
import('$RUNTIME_DIR/packages/happy-cli/dist/daemon/automationMain.mjs').then(async m => {
  if (typeof m.automationWorkerMain !== 'function') throw new Error('missing exports');
  console.log('WSL2_RUNTIME_IMPORT_OK');
});
"
tar -czf "$STAGE/$WSL_COMPONENT_NAME" -C "$RUNTIME_DIR" .
WSL_COMPONENT_SHA256="$(sha256sum "$STAGE/$WSL_COMPONENT_NAME" | awk '{print $1}')"
WSL_COMPONENT_BYTES="$(stat -c '%s' "$STAGE/$WSL_COMPONENT_NAME")"
echo "[win-pkg] Standalone optional WSL2 component: $WSL_COMPONENT_NAME ($(du -sh "$STAGE/$WSL_COMPONENT_NAME" | awk '{print $1}'), sha256=${WSL_COMPONENT_SHA256:0:16}...)"

echo "[win-pkg] 5/8 Fetching & verifying portable Windows x64 node.exe + codex.exe..."
mkdir -p "$STAGE/pkg/runtime-win"
if [[ "$BUNDLE_WIN_NODE" == "1" ]]; then
    WIN_NODE_ZIP="$CACHE_DIR/node-${WIN_NODE_VER}-win-x64.zip"
    if [[ ! -f "$WIN_NODE_ZIP" ]] || [[ "$(sha256sum "$WIN_NODE_ZIP" | awk '{print $1}')" != "$WIN_NODE_ZIP_SHA256" ]]; then
        curl -fsSL --retry 3 "$WIN_NODE_MIRROR" -o "${WIN_NODE_ZIP}.tmp"
        GOT_SHA="$(sha256sum "${WIN_NODE_ZIP}.tmp" | awk '{print $1}')"
        if [[ "$GOT_SHA" != "$WIN_NODE_ZIP_SHA256" ]]; then
            echo "[win-pkg] Windows Node SHA-256 mismatch: got $GOT_SHA expected $WIN_NODE_ZIP_SHA256" >&2
            rm -f "${WIN_NODE_ZIP}.tmp"
            exit 1
        fi
        mv "${WIN_NODE_ZIP}.tmp" "$WIN_NODE_ZIP"
    fi
    unzip -p "$WIN_NODE_ZIP" "node-${WIN_NODE_VER}-win-x64/node.exe" > "$STAGE/pkg/runtime-win/node.exe"
    test -s "$STAGE/pkg/runtime-win/node.exe"
    ls -lh "$STAGE/pkg/runtime-win/node.exe"
fi

if [[ "$BUNDLE_WIN_CODEX" == "1" ]]; then
    CODEX_WIN_ARCHIVE="$CACHE_DIR/openai-codex-0.173.0-win32-x64.tgz"
    if [[ ! -f "$CODEX_WIN_ARCHIVE" ]] || [[ "$(openssl dgst -sha512 -binary "$CODEX_WIN_ARCHIVE" | openssl base64 -A)" != "$CODEX_WIN_INTEGRITY" ]]; then
        mkdir -p "$STAGE/codex-win-dl"
        npm pack --quiet --pack-destination "$STAGE/codex-win-dl" '@openai/codex@0.173.0-win32-x64'
        GOT_WIN_INT="$(openssl dgst -sha512 -binary "$STAGE/codex-win-dl/openai-codex-0.173.0-win32-x64.tgz" | openssl base64 -A)"
        if [[ "$GOT_WIN_INT" != "$CODEX_WIN_INTEGRITY" ]]; then
            echo "[win-pkg] Unexpected @openai/codex win32 integrity: $GOT_WIN_INT" >&2
            exit 1
        fi
        mv "$STAGE/codex-win-dl/openai-codex-0.173.0-win32-x64.tgz" "$CODEX_WIN_ARCHIVE"
    fi
    mkdir -p "$STAGE/pkg/runtime-win/codex"
    tar -xzf "$CODEX_WIN_ARCHIVE" -C "$STAGE/pkg/runtime-win/codex" --strip-components=3 package/vendor/x86_64-pc-windows-msvc
    test -s "$STAGE/pkg/runtime-win/codex/bin/codex.exe"
    ls -lh "$STAGE/pkg/runtime-win/codex/bin/codex.exe"
fi

WIN_DESKTOP_VER="none"
WIN_DESKTOP_SHA256="none"
if [[ "$BUNDLE_WIN_DESKTOP" == "1" ]]; then
    echo "[win-pkg] 5b/8 Building & verifying lightweight Windows Desktop shell (HappyDesktop.exe)..."
    [[ -f "$HAPPY_ROOT/deploy/win-desktop/build-win-desktop.sh" ]] || {
        echo "[win-pkg] ERROR: Missing deploy/win-desktop/build-win-desktop.sh" >&2
        exit 1
    }
    mkdir -p "$STAGE/desktop-out"
    bash "$HAPPY_ROOT/deploy/win-desktop/build-win-desktop.sh" \
        --output-dir "$STAGE/desktop-out" \
        --target-dir 'D:\happy-desktop-target' \
        --skip-tests
    (
        cd "$STAGE/desktop-out"
        sha256sum -c HappyDesktop.exe.sha256
    )
    WIN_DESKTOP_SHA256="$(sha256sum "$STAGE/desktop-out/HappyDesktop.exe" | awk '{print $1}')"
    WIN_DESKTOP_VER="$(node -e '
const fs = require("node:fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const expectedSha = process.argv[2];
const actualBytes = fs.statSync(process.argv[3]).size;
const ver = m.desktopVersion || m.version;
if (m.sha256 !== expectedSha || Number(m.bytes) !== actualBytes || !ver) {
  throw new Error("desktop-build-manifest mismatch");
}
process.stdout.write(String(ver));
' "$STAGE/desktop-out/desktop-build-manifest.json" "$WIN_DESKTOP_SHA256" "$STAGE/desktop-out/HappyDesktop.exe")"
    cp "$STAGE/desktop-out/HappyDesktop.exe" "$STAGE/pkg/HappyDesktop.exe"
    ls -lh "$STAGE/pkg/HappyDesktop.exe"
fi

echo "[win-pkg] 6/7 Assembling launcher, scripts, defaults, metadata, and zero-secret check (formal Web served remotely, no duplicate web/ bundle)..."
mkdir -p "$STAGE/pkg/launcher" "$STAGE/pkg/scripts"
cp "$SCRIPT_DIR/launcher/server.mjs" "$STAGE/pkg/launcher/server.mjs"
"$NODE_BIN" --check "$STAGE/pkg/launcher/server.mjs"
cp "$SCRIPT_DIR/scripts/"*.cmd "$SCRIPT_DIR/scripts/"*.ps1 "$SCRIPT_DIR/scripts/cli-62249c8.sha256" "$STAGE/pkg/scripts/"
cp "$SCRIPT_DIR/scripts/download-component.mjs" "$STAGE/pkg/scripts/download-component.mjs"
"$NODE_BIN" --check "$STAGE/pkg/scripts/download-component.mjs"
cp "$SCRIPT_DIR/scripts/wsl-ops.sh" "$STAGE/pkg/scripts/wsl-ops.sh"
chmod +x "$STAGE/pkg/scripts/wsl-ops.sh"
bash -n "$STAGE/pkg/scripts/wsl-ops.sh"
cp "$SCRIPT_DIR/templates/Install-Happy-Windows.cmd" "$STAGE/pkg/"
cp "$SCRIPT_DIR/README-WINDOWS.md" "$STAGE/pkg/README-WINDOWS.md"

node -e '
const fs = require("node:fs");
const rawRelay = (process.argv[1] || "").trim();
const rawOrigin = (process.argv[2] || "").trim();
const androidApkUrl = (process.argv[3] || "").trim();
const iosTestFlightUrl = (process.argv[4] || "").trim();
const checkHttps = (label, v) => {
  if (!v) return "";
  const u = new URL(v);
  if (u.protocol !== "https:" || u.username || u.password) {
    throw new Error(`${label} must be a clean https:// URL without credentials`);
  }
  return u.toString();
};
let defaultRemoteOrigin = "";
let relayPath = "/home-relay";
let defaultRelayUrl = "";
const target = rawRelay || rawOrigin;
if (target) {
  const u = new URL(target);
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) {
    throw new Error("defaultRelayUrl/defaultOrigin must be a clean https:// URL without credentials, query, or hash");
  }
  defaultRemoteOrigin = u.origin;
  const cleanedPath = u.pathname.replace(/\/+$/, "");
  if (cleanedPath) relayPath = cleanedPath;
  defaultRelayUrl = `${defaultRemoteOrigin}${relayPath}`;
}
const wslComponentVersion = (process.argv[6] || "").trim();
const wslComponentFilename = (process.argv[7] || "").trim();
const wslComponentSha256 = (process.argv[8] || "").trim().toLowerCase();
const wslComponentSizeBytes = Number(process.argv[9] || 0);
const wslComponentUrl = checkHttps("wslRuntimeUrl", (process.argv[10] || "").trim());
const wslTrustedOrigins = wslComponentUrl ? [new URL(wslComponentUrl).origin] : [];
if (!/^[a-f0-9]{64}$/.test(wslComponentSha256)) {
  throw new Error("Invalid WSL2 component SHA-256 digest");
}
const defaultFormalWebUrl = defaultRemoteOrigin ? `${defaultRemoteOrigin}/happy/` : "";
fs.writeFileSync(process.argv[5], JSON.stringify({
  defaultRuntimeMode: "windows",
  defaultRelayUrl,
  defaultRemoteOrigin,
  defaultFormalWebUrl,
  relayPath,
  controlPath: "/happy-control",
  mobileDownloads: {
    androidStoreUrl: "https://play.google.com/store/apps/details?id=com.ex3ndr.happy",
    androidApkUrl: checkHttps("androidApkUrl", androidApkUrl),
    iosStoreUrl: "https://apps.apple.com/us/app/happy-claude-code-client/id6748571505",
    iosTestFlightUrl: checkHttps("iosTestFlightUrl", iosTestFlightUrl),
  },
  wsl2Component: {
    version: wslComponentVersion,
    filename: wslComponentFilename,
    sha256: wslComponentSha256,
    sizeBytes: wslComponentSizeBytes,
    downloadUrl: wslComponentUrl,
    trustedOrigins: wslTrustedOrigins,
  },
}, null, 2) + "\n");
' "$DEFAULT_RELAY_URL" "$DEFAULT_ORIGIN" "$ANDROID_APK_URL" "$IOS_TESTFLIGHT_URL" "$STAGE/pkg/defaults.json" \
  "$VERSION" "$WSL_COMPONENT_NAME" "$WSL_COMPONENT_SHA256" "$WSL_COMPONENT_BYTES" "$WSL_RUNTIME_URL"

cat > "$STAGE/pkg/VERSION" <<EOF
${VERSION}
Happy ${HAPPY_SHA}
TestLoop ${TESTLOOP_SHA}
BuildNumber ${BUILD_NUMBER}
DefaultRuntimeMode windows
SupportedRuntimeModes windows,wsl2
BundledWinNode $([[ "$BUNDLE_WIN_NODE" == "1" ]] && echo "$WIN_NODE_VER" || echo "none")
BundledWinCodex $([[ "$BUNDLE_WIN_CODEX" == "1" ]] && echo "0.173.0-win32-x64" || echo "none")
BundledWinDesktop ${WIN_DESKTOP_VER}
BundledWinDesktopSha256 ${WIN_DESKTOP_SHA256}
Wsl2OptionalComponent ${WSL_COMPONENT_NAME}
Wsl2OptionalComponentSha256 ${WSL_COMPONENT_SHA256}
Wsl2OptionalComponentBytes ${WSL_COMPONENT_BYTES}
Wsl2LinuxNode ${NODE_VER}
Wsl2LinuxCodex 0.173.0-linux-x64
DefaultRelay ${DEFAULT_RELAY_URL:-${DEFAULT_ORIGIN:-generic}}
BuiltAt $(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF

# Exact relative paths, including files inside the compressed Worker. Uninstall
# never recursively deletes a directory just because it has a familiar name.
(
    cd "$STAGE/pkg"
    find scripts launcher runtime-win -type f
    cd "$STAGE"
    find worker-win -type f
    # Some package-manager directories contain no files, even after extraction.
    find worker-win -type d -empty -printf '%p/\n'
) | LC_ALL=C sort > "$STAGE/pkg/program-files.txt"

# Zero-secret & personal-host sanity guard
if grep -rqE "BEGIN (ENCRYPTED )?PRIVATE KEY|hsvc1\.|sk-[A-Za-z0-9]{20,}|(OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)=[A-Za-z0-9_-]{8,}|desktop-8ut4p0p|taild92624|100\.116\.89\.36" \
    "$STAGE/pkg/launcher" "$STAGE/pkg/scripts" "$STAGE/pkg/"*.cmd "$STAGE/pkg/VERSION" "$STAGE/pkg/defaults.json" "$STAGE/pkg/README-WINDOWS.md" "$WIN_WORKER_DIR/worker-bootstrap.mjs" "$WIN_WORKER_DIR/provider-runtime.mjs"; then
    echo "[win-pkg] ERROR: Sensitive or hardcoded live credential marker detected in package!" >&2
    exit 1
fi
if [[ -e "$STAGE/pkg/web" ]]; then
    echo "[win-pkg] ERROR: Unexpected duplicate web/ bundle found in staged Windows package!" >&2
    exit 1
fi

# Verify zero symlinks across the entire staged Windows payload
ALL_SYMLINKS="$(find "$STAGE/pkg" -type l | wc -l)"
if [[ "$ALL_SYMLINKS" != "0" ]]; then
    echo "[win-pkg] ERROR: Found $ALL_SYMLINKS symlinks inside staged ZIP payload!" >&2
    find "$STAGE/pkg" -type l | head -n 20 >&2
    exit 1
fi

(
    cd "$STAGE/pkg"
    find . -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum > SHA256SUMS
)

echo "[win-pkg] Package top-level uncompressed breakdown:"
du -sh "$STAGE/pkg"/* | sort -hr

echo "[win-pkg] 7/7 Creating slim default Windows ZIP + standalone optional WSL2 component + SHA-256 manifests..."
mkdir -p "$OUTPUT_DIR"
ZIP_DEST="$OUTPUT_DIR/${PKG_NAME}.zip"
WSL_COMP_DEST="$OUTPUT_DIR/${WSL_COMPONENT_NAME}"
rm -f "$ZIP_DEST" "${ZIP_DEST}.sha256" "$WSL_COMP_DEST" "${WSL_COMP_DEST}.sha256" "$OUTPUT_DIR/ARTIFACTS.sha256"
cp "$STAGE/pkg/SHA256SUMS" "$OUTPUT_DIR/SHA256SUMS"
cp "$STAGE/pkg/README-WINDOWS.md" "$OUTPUT_DIR/README-WINDOWS.md"
cp "$STAGE/pkg/VERSION" "$OUTPUT_DIR/VERSION"
mv "$STAGE/$WSL_COMPONENT_NAME" "$WSL_COMP_DEST"

mkdir -p "$STAGE/archive_root"
# Keep internal ZIP root folder short ('happy-win') so Windows Explorer / Expand-Archive stay well under MAX_PATH (260 chars)
mv "$STAGE/pkg" "$STAGE/archive_root/happy-win"
(
    cd "$STAGE/archive_root"
    zip -q -r "$ZIP_DEST" "happy-win"
)
SETUP="HappySetup-${VERSION}-x64.exe"
echo "[win-pkg] Compiling per-user installer with Inno Setup..."
(
    export PATH="$PATH:/mnt/c/Windows/System32/WindowsPowerShell/v1.0"
    win_temp="$(powershell.exe -NoProfile -NonInteractive -Command '[IO.Path]::GetTempPath()' </dev/null | tr -d '\r\n')"
    work="$(mktemp -d "$(wslpath -u "$win_temp")/happy-inno-XXXXXXXX")"
    trap 'rm -rf -- "$work"' EXIT
    cp "$SCRIPT_DIR/Happy.iss" "$SCRIPT_DIR/build-installer.ps1" "$work/"
    cp -r "$STAGE/archive_root/happy-win" "$work/payload"
    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass \
        -File "$(wslpath -w "$work/build-installer.ps1")" -Version "$VERSION" -BuildNumber "$BUILD_NUMBER" </dev/null
    cp "$work/out/$SETUP" "$OUTPUT_DIR/$SETUP"
)
(
    cd "$OUTPUT_DIR"
    for artifact in "${PKG_NAME}.zip" "$WSL_COMPONENT_NAME" "$SETUP"; do
        sha256sum "$artifact" | tee "$artifact.sha256"
    done > ARTIFACTS.sha256
)

echo "[win-pkg] DONE:"
ls -lh "$ZIP_DEST" "${ZIP_DEST}.sha256" "$WSL_COMP_DEST" "${WSL_COMP_DEST}.sha256"
cat "$OUTPUT_DIR/ARTIFACTS.sha256"
