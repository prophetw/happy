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
HAPPY_SHORT="${HAPPY_SHA:0:12}"
TESTLOOP_SHA="unknown"
if [[ -d "$TESTLOOP_ROOT/.git" ]]; then
    TESTLOOP_SHA="$(git -C "$TESTLOOP_ROOT" rev-parse HEAD)"
fi
VERSION="0.3.0-win-trial+${HAPPY_SHORT}"
PKG_NAME="happy-client-worker-${VERSION}-win-x64"

REGISTRY="https://registry.npmmirror.com"
export NPM_CONFIG_REGISTRY="$REGISTRY"
export COREPACK_NPM_REGISTRY="$REGISTRY"
export NO_UPDATE_NOTIFIER=1

NODE_BIN="$(realpath "$(command -v node)")"
NODE_VER="$("$NODE_BIN" -v)"
WIN_NODE_VER="v22.22.0"
WIN_NODE_ZIP_SHA256="c97fa376d2becdc8863fcd3ca2dd9a83a9f3468ee7ccf7a6d076ec66a645c77a"
WIN_NODE_MIRROR="https://mirrors.aliyun.com/nodejs-release/${WIN_NODE_VER}/node-${WIN_NODE_VER}-win-x64.zip"

echo "[win-pkg] Happy SHA      : $HAPPY_SHA"
echo "[win-pkg] TestLoop SHA   : $TESTLOOP_SHA"
echo "[win-pkg] Bundled Linux  : $NODE_BIN ($NODE_VER)"
echo "[win-pkg] Bundle WinNode : $BUNDLE_WIN_NODE ($WIN_NODE_VER via mirrors.aliyun.com)"
echo "[win-pkg] Default Relay  : ${DEFAULT_RELAY_URL:-${DEFAULT_ORIGIN:-<generic-empty>}}"
echo "[win-pkg] Output dir     : $OUTPUT_DIR"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cd "$HAPPY_ROOT"

echo "[win-pkg] 1/7 Building happy-wire, happy-agent, happy-cli in isolated stage..."
pnpm --filter @slopus/happy-wire build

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

echo "[win-pkg] 2/7 Staging slim production dependencies (excluding unused happy-terminal/prisma/musl duplicates)..."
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

echo "[win-pkg] 3/7 Assembling slim Linux x64 Worker runtime tarball & verifying imports..."
RUNTIME_DIR="$STAGE/runtime"
mkdir -p "$RUNTIME_DIR/node/bin" "$RUNTIME_DIR/codex" "$STAGE/codex-download"
cp "$NODE_BIN" "$RUNTIME_DIR/node/bin/node"
chmod 0755 "$RUNTIME_DIR/node/bin/node"

node "$SCRIPT_DIR/stage-worker-deps.mjs" \
    "$STAGE/deps" "$RUNTIME_DIR" happy-cli happy-agent happy-wire

cp -a "$STAGE/build/packages/happy-agent/"{dist,bin,skills} "$RUNTIME_DIR/packages/happy-agent/"
cp -a "$STAGE/build/packages/happy-wire/dist" "$RUNTIME_DIR/packages/happy-wire/"
cp -a "$STAGE/build/packages/happy-cli/"{dist,bin,scripts} "$RUNTIME_DIR/packages/happy-cli/"
mkdir -p "$RUNTIME_DIR/packages/happy-cli/tools/archives"
cp packages/happy-cli/tools/archives/{*-x64-linux.tar.gz,*-LICENSE} "$RUNTIME_DIR/packages/happy-cli/tools/archives/"
node "$RUNTIME_DIR/packages/happy-cli/scripts/unpack-tools.cjs"
rm -rf "$RUNTIME_DIR/packages/happy-cli/tools/archives"

# Bundle static Linux x64 Codex CLI binary (same pinned version & SHA-512; zero credentials)
npm pack --quiet --pack-destination "$STAGE/codex-download" '@openai/codex@0.173.0-linux-x64'
CODEX_ARCHIVE="$STAGE/codex-download/openai-codex-0.173.0-linux-x64.tgz"
CODEX_INTEGRITY="$(openssl dgst -sha512 -binary "$CODEX_ARCHIVE" | openssl base64 -A)"
if [[ "$CODEX_INTEGRITY" != '1iXZmfXdp3fWRIAeqrExaXVubw695SpJS/HEMM7dfwTVkUdbGK1fVLkQIFT68HNwOAUkHZpvjEDargiRzNfBAg==' ]]; then
    echo "[win-pkg] Unexpected @openai/codex integrity: $CODEX_INTEGRITY" >&2
    exit 1
fi
tar -xzf "$CODEX_ARCHIVE" -C "$RUNTIME_DIR/codex" --strip-components=3 package/vendor/x86_64-unknown-linux-musl
rm -rf "$STAGE/codex-download"

cp "$SCRIPT_DIR/worker/worker-bootstrap.mjs" "$RUNTIME_DIR/worker-bootstrap.mjs"
cp "$SCRIPT_DIR/worker/provider-runtime.mjs" "$RUNTIME_DIR/provider-runtime.mjs"
cp "$HAPPY_ROOT/deploy/dot-single-host/model-catalog.mjs" "$RUNTIME_DIR/model-catalog.mjs"
chmod 0755 "$RUNTIME_DIR/worker-bootstrap.mjs"
chmod -R a+rX "$RUNTIME_DIR"

# Smoke test the slimmed runtime imports cleanly with the bundled Linux Node
"$RUNTIME_DIR/node/bin/node" --check "$RUNTIME_DIR/worker-bootstrap.mjs"
"$RUNTIME_DIR/node/bin/node" --check "$RUNTIME_DIR/provider-runtime.mjs"
"$RUNTIME_DIR/node/bin/node" -e "
import('$RUNTIME_DIR/packages/happy-cli/dist/daemon/automationMain.mjs').then(async m => {
  if (typeof m.automationWorkerMain !== 'function' || typeof m.automationMetadataMain !== 'function') throw new Error('missing exports');
  const a = await import('$RUNTIME_DIR/packages/happy-agent/dist/automation/rest/index.mjs');
  if (typeof a.signWorkerRegistrationProof !== 'function') throw new Error('missing signWorkerRegistrationProof');
  console.log('SLIM_RUNTIME_IMPORT_OK');
});
"

echo "[win-pkg] Slim runtime uncompressed breakdown:"
du -sh "$RUNTIME_DIR"/* | sort -hr

mkdir -p "$STAGE/pkg"
tar -czf "$STAGE/pkg/worker-runtime-linux-x64.tar.gz" -C "$RUNTIME_DIR" .

echo "[win-pkg] 4/7 Fetching & SHA-256 verifying portable Windows x64 node.exe (Aliyun mirror)..."
if [[ "$BUNDLE_WIN_NODE" == "1" ]]; then
    CACHE_DIR="/tmp/happy-win-node-cache"
    mkdir -p "$CACHE_DIR"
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
    mkdir -p "$STAGE/pkg/runtime-win"
    unzip -p "$WIN_NODE_ZIP" "node-${WIN_NODE_VER}-win-x64/node.exe" > "$STAGE/pkg/runtime-win/node.exe"
    test -s "$STAGE/pkg/runtime-win/node.exe"
    ls -lh "$STAGE/pkg/runtime-win/node.exe"
fi

echo "[win-pkg] 5/7 Exporting Happy Web client static bundle (root baseUrl, no secrets)..."
if [[ -n "${HAPPY_WIN_WEB_EXPORT:-}" && -s "${HAPPY_WIN_WEB_EXPORT}/index.html" ]]; then
    cp -a "$HAPPY_WIN_WEB_EXPORT" "$STAGE/pkg/web"
else
    EXPO_NO_DOTENV=1 EXPO_PUBLIC_DISABLE_ANALYTICS=1 APP_ENV=production HAPPY_WEB_BASE_PATH= HAPPY_BUILD_COMMIT_SHA="$HAPPY_SHA" \
        pnpm --filter happy-app exec expo export --platform web --output-dir "$STAGE/pkg/web"
fi
test -s "$STAGE/pkg/web/index.html"

echo "[win-pkg] 6/7 Assembling Windows launcher, scripts, defaults, metadata, and zero-secret check..."
mkdir -p "$STAGE/pkg/launcher" "$STAGE/pkg/scripts"
cp "$SCRIPT_DIR/launcher/server.mjs" "$STAGE/pkg/launcher/server.mjs"
"$NODE_BIN" --check "$STAGE/pkg/launcher/server.mjs"
cp "$SCRIPT_DIR/scripts/"*.ps1 "$STAGE/pkg/scripts/"
cp "$SCRIPT_DIR/scripts/wsl-ops.sh" "$STAGE/pkg/scripts/wsl-ops.sh"
chmod +x "$STAGE/pkg/scripts/wsl-ops.sh"
bash -n "$STAGE/pkg/scripts/wsl-ops.sh"
cp "$SCRIPT_DIR/templates/Install-Happy-Windows.cmd" "$STAGE/pkg/Install-Happy-Windows.cmd"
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
fs.writeFileSync(process.argv[5], JSON.stringify({
  defaultRelayUrl,
  defaultRemoteOrigin,
  relayPath,
  controlPath: "/happy-control",
  mobileDownloads: {
    androidStoreUrl: "https://play.google.com/store/apps/details?id=com.ex3ndr.happy",
    androidApkUrl: checkHttps("androidApkUrl", androidApkUrl),
    iosStoreUrl: "https://apps.apple.com/us/app/happy-claude-code-client/id6748571505",
    iosTestFlightUrl: checkHttps("iosTestFlightUrl", iosTestFlightUrl),
  },
}, null, 2) + "\n");
' "$DEFAULT_RELAY_URL" "$DEFAULT_ORIGIN" "$ANDROID_APK_URL" "$IOS_TESTFLIGHT_URL" "$STAGE/pkg/defaults.json"

cat > "$STAGE/pkg/VERSION" <<EOF
${VERSION}
Happy ${HAPPY_SHA}
TestLoop ${TESTLOOP_SHA}
BundledLinuxNode ${NODE_VER}
BundledWinNode $([[ "$BUNDLE_WIN_NODE" == "1" ]] && echo "$WIN_NODE_VER" || echo "none")
BundledCodex 0.173.0-linux-x64
DefaultRelay ${DEFAULT_RELAY_URL:-${DEFAULT_ORIGIN:-generic}}
BuiltAt $(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF

# Zero-secret sanity guard (no private keys, service tokens, API keys, or local hostnames)
if grep -rnE "BEGIN (ENCRYPTED )?PRIVATE KEY|hsvc1\.|sk-[A-Za-z0-9]{20,}|(OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)=[A-Za-z0-9_-]{8,}|desktop-8ut4p0p" \
    "$STAGE/pkg/launcher" "$STAGE/pkg/scripts" "$STAGE/pkg/Install-Happy-Windows.cmd" "$STAGE/pkg/VERSION" "$STAGE/pkg/web/index.html" "$STAGE/pkg/defaults.json"; then
    echo "[win-pkg] ERROR: Sensitive or hardcoded live credential marker detected in package!" >&2
    exit 1
fi

(
    cd "$STAGE/pkg"
    find . -maxdepth 3 -type f ! -name 'SHA256SUMS' | sed 's|^\./||' | sort | xargs sha256sum > SHA256SUMS
)

echo "[win-pkg] 7/7 Creating distributable Windows ZIP archive + SHA-256..."
mkdir -p "$OUTPUT_DIR"
ZIP_DEST="$OUTPUT_DIR/${PKG_NAME}.zip"
rm -f "$ZIP_DEST" "${ZIP_DEST}.sha256"
mkdir -p "$STAGE/archive_root"
mv "$STAGE/pkg" "$STAGE/archive_root/${PKG_NAME}"
(
    cd "$STAGE/archive_root"
    zip -q -r "$ZIP_DEST" "${PKG_NAME}"
)
(
    cd "$OUTPUT_DIR"
    sha256sum "${PKG_NAME}.zip" > "${PKG_NAME}.zip.sha256"
)

echo "[win-pkg] DONE:"
ls -lh "$ZIP_DEST" "${ZIP_DEST}.sha256"
cat "${ZIP_DEST}.sha256"
