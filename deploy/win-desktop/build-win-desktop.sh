#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUTPUT_DIR="$REPO_ROOT/.e2e-artifacts/win-desktop"
TARGET_DIR='D:\happy-desktop-target'
SKIP_TESTS=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --output-dir)
            OUTPUT_DIR="$2"
            shift 2
            ;;
        --target-dir)
            TARGET_DIR="$2"
            shift 2
            ;;
        --skip-tests)
            SKIP_TESTS=1
            shift
            ;;
        *)
            echo "Unknown argument: $1" >&2
            exit 2
            ;;
    esac
done

mkdir -p "$OUTPUT_DIR"

# The managed release unit uses a minimal Linux PATH without Windows interop tools.
if ! command -v powershell.exe >/dev/null 2>&1 && [[ -x /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe ]]; then
    export PATH="$PATH:/mnt/c/Windows/System32/WindowsPowerShell/v1.0"
fi
if ! command -v powershell.exe >/dev/null 2>&1 || ! command -v wslpath >/dev/null 2>&1; then
    echo "[win-desktop] ERROR: powershell.exe / wslpath not available. Run deploy/win-desktop/build-win-desktop.ps1 directly on Windows." >&2
    exit 1
fi

# Copy only the minimal desktop build sources into a native Windows staging dir so Cargo/MSVC
# builds on local NTFS (fast & avoids UNC path issues in cmd/build scripts), then copy artifacts back.
STAGE_WIN_ROOT="C:\\Users\\${WINDOWS_USER:-Prophet}\\AppData\\Local\\Temp\\happy-desktop-src-$$"
WIN_STAGE_DIR="$(powershell.exe -NoProfile -NonInteractive -Command '
  $d = Join-Path $env:TEMP ("happy-desktop-stage-" + [guid]::NewGuid().ToString("N").Substring(0,8))
  New-Item -ItemType Directory -Path $d -Force | Out-Null
  Write-Output $d
' </dev/null | tr -d '\r\n')"
WSL_STAGE_DIR="$(wslpath -u "$WIN_STAGE_DIR")"

cleanup() {
    rm -rf "$WSL_STAGE_DIR" || true
}
trap cleanup EXIT

mkdir -p "$WSL_STAGE_DIR/packages/happy-app" "$WSL_STAGE_DIR/deploy"
tar -cf - --exclude='target' -C "$REPO_ROOT/packages/happy-app" src-tauri | tar -xf - -C "$WSL_STAGE_DIR/packages/happy-app"
tar -cf - -C "$REPO_ROOT/deploy" win-desktop | tar -xf - -C "$WSL_STAGE_DIR/deploy"

SOURCE_SHA="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
WIN_OUT_DIR="$WIN_STAGE_DIR\\out"
EXTRA_FLAGS=""
if [[ "$SKIP_TESTS" == "1" ]]; then
    EXTRA_FLAGS="-SkipTests"
fi

echo "[win-desktop] Staged Windows build dir: $WIN_STAGE_DIR"
powershell.exe -NoProfile -NonInteractive -Command "
  \$ErrorActionPreference = 'Stop'
  & '$WIN_STAGE_DIR\deploy\win-desktop\build-win-desktop.ps1' -OutputDir '$WIN_OUT_DIR' -TargetDir '$TARGET_DIR' $EXTRA_FLAGS
  exit \$LASTEXITCODE
" </dev/null

# Stamp real repo SHA into manifest since staged dir is not a git repo
if [[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    python3 -c '
import json, sys
p = sys.argv[1]
sha = sys.argv[2]
with open(p, "r", encoding="utf-8") as f:
    d = json.load(f)
d["sourceSHA"] = sha
with open(p, "w", encoding="utf-8") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
' "$WSL_STAGE_DIR/out/desktop-build-manifest.json" "$SOURCE_SHA"
fi

cp -f "$WSL_STAGE_DIR/out/HappyDesktop.exe" "$OUTPUT_DIR/HappyDesktop.exe"
cp -f "$WSL_STAGE_DIR/out/HappyDesktop.exe.sha256" "$OUTPUT_DIR/HappyDesktop.exe.sha256"
cp -f "$WSL_STAGE_DIR/out/desktop-build-manifest.json" "$OUTPUT_DIR/desktop-build-manifest.json"

echo "[win-desktop] Artifacts collected in: $OUTPUT_DIR"
ls -lh "$OUTPUT_DIR/HappyDesktop.exe" "$OUTPUT_DIR/HappyDesktop.exe.sha256" "$OUTPUT_DIR/desktop-build-manifest.json"
cat "$OUTPUT_DIR/desktop-build-manifest.json"
