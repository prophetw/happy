#!/usr/bin/env bash
set -euo pipefail
export LANG=C.UTF-8 LC_ALL=C.UTF-8

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$APP_DIR/../.." && pwd)"

SIGNING_ENV="${HAPPY_ANDROID_SIGNING_ENV:-$HOME/.local/share/happy-android-signing/signing.env}"
VERSION_CODE="${EXPO_ANDROID_VERSION_CODE:?Set the next Android version code}"
[[ "${HAPPY_RELEASE_SOURCE:-}" == "$(git -C "$REPO_ROOT" rev-parse HEAD)" ]] || {
  echo 'Use scripts/happy-release android build' >&2; exit 2;
}
node "$REPO_ROOT/patches/verify.cjs" app
OUTPUT_DIR="${HAPPY_ANDROID_OUTPUT_DIR:-}"
JAVA_HOME_DEFAULT="$HOME/.local/share/kid-talk-android/jdk-17"
ANDROID_SDK_DEFAULT="$HOME/.local/share/kid-talk-android/sdk"

if [ ! -f "$SIGNING_ENV" ]; then
  echo "ERROR: Signing env file not found: $SIGNING_ENV" >&2
  exit 1
fi

export JAVA_HOME="${JAVA_HOME:-$JAVA_HOME_DEFAULT}"
export ANDROID_HOME="${ANDROID_HOME:-$ANDROID_SDK_DEFAULT}"
export ANDROID_SDK_ROOT="${ANDROID_SDK_ROOT:-$ANDROID_HOME}"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/build-tools/36.0.0:$PATH"

# Load signing credentials without printing them
set -a
# shellcheck disable=SC1090
source "$SIGNING_ENV"
set +a

if [ -z "${HAPPY_ANDROID_KEYSTORE_FILE:-}" ] || [ ! -f "$HAPPY_ANDROID_KEYSTORE_FILE" ]; then
  echo "ERROR: Keystore file missing: ${HAPPY_ANDROID_KEYSTORE_FILE:-<unset>}" >&2
  exit 1
fi

export APP_ENV="preview"
export EXPO_OWNER="prophetwayen"
export EAS_PROJECT_ID="1d018bd8-34db-4b57-a0a9-61f24671153e"
export EXPO_UPDATES_URL="https://u.expo.dev/1d018bd8-34db-4b57-a0a9-61f24671153e"
export EXPO_UPDATES_CHANNEL="android-internal"
export EXPO_APP_NAME="Happy 内测"
export EXPO_ANDROID_PACKAGE="com.prophetwayen.happy.internal"
export EXPO_ANDROID_VERSION_CODE="$VERSION_CODE"
export EXPO_ANDROID_DISABLE_GOOGLE_SERVICES="1"
export EXPO_PUBLIC_HAPPY_SERVER_URL="https://szsp.suitbim.com.cn:7100/home-relay"
export HAPPY_ANDROID_RELEASE_SIGNING="1"
export SHARP_IGNORE_GLOBAL_LIBVIPS="1"
export NODE_ENV="production"

if [ -z "${HAPPY_BUILD_COMMIT_SHA:-}" ]; then
  export HAPPY_BUILD_COMMIT_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD)"
fi
if [ -z "${HAPPY_BUILD_COMMIT_TIMESTAMP:-}" ]; then
  export HAPPY_BUILD_COMMIT_TIMESTAMP="$(git -C "$REPO_ROOT" show -s --format=%cI "$HAPPY_BUILD_COMMIT_SHA")"
fi

echo "==> Building Happy Android Internal Release APK"
echo "    Commit:      $HAPPY_BUILD_COMMIT_SHA"
echo "    Package:     $EXPO_ANDROID_PACKAGE"
echo "    VersionCode: $EXPO_ANDROID_VERSION_CODE"
echo "    Channel:     $EXPO_UPDATES_CHANNEL"
echo "    Relay:       $EXPO_PUBLIC_HAPPY_SERVER_URL"
echo "    JAVA_HOME:   $JAVA_HOME"
echo "    ANDROID_SDK: $ANDROID_HOME"

cd "$REPO_ROOT"
test -s packages/happy-wire/dist/index.mjs

cd "$APP_DIR"
pnpm exec expo prebuild --platform android --clean --no-install

cd "$APP_DIR/android"
./gradlew assembleRelease --max-workers=4 \
  --no-daemon \
  -Dorg.gradle.jvmargs="-Xmx4096m -XX:MaxMetaspaceSize=1024m" \
  -PreactNativeArchitectures="${REACT_NATIVE_ARCHITECTURES:-armeabi-v7a,arm64-v8a,x86,x86_64}"

APK_SRC="$APP_DIR/android/app/build/outputs/apk/release/app-release.apk"
if [ ! -f "$APK_SRC" ]; then
  echo "ERROR: Expected APK not found at $APK_SRC" >&2
  exit 1
fi

echo "==> Verifying APK signature via apksigner"
apksigner verify --verbose --print-certs "$APK_SRC"

if [ -n "$OUTPUT_DIR" ]; then
  mkdir -p "$OUTPUT_DIR"
  SHORT_SHA="$(echo "$HAPPY_BUILD_COMMIT_SHA" | cut -c1-12)"
  OUT_NAME="happy-android-internal-${HAPPY_APP_VERSION:?}-vc${VERSION_CODE}-${SHORT_SHA}.apk"
  test ! -e "$OUTPUT_DIR/$OUT_NAME"
  cp "$APK_SRC" "$OUTPUT_DIR/$OUT_NAME"
  (cd "$OUTPUT_DIR" && sha256sum "$OUT_NAME" > "${OUT_NAME}.sha256")
  echo "==> Saved APK: $OUTPUT_DIR/$OUT_NAME"
  cat "$OUTPUT_DIR/${OUT_NAME}.sha256"
else
  echo "==> Built APK: $APK_SRC"
  sha256sum "$APK_SRC"
fi
