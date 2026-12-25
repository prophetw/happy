param(
    [string]$OutputDir = "",
    [string]$TargetDir = "",
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir "..\.."))
$tauriDir = Join-Path $repoRoot "packages\happy-app\src-tauri"
$manifestPath = Join-Path $tauriDir "Cargo.toml"
$tauriConfPath = Join-Path $tauriDir "tauri.win-desktop.conf.json"

if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "Missing Cargo.toml at $manifestPath"
}
if (-not (Test-Path -LiteralPath $tauriConfPath -PathType Leaf)) {
    throw "Missing tauri.win-desktop.conf.json at $tauriConfPath"
}

if (-not $OutputDir) {
    $OutputDir = Join-Path $repoRoot ".e2e-artifacts\win-desktop"
}
$OutputDir = [System.IO.Path]::GetFullPath($OutputDir)
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

# Locate cargo (including standard user-space rustup path)
$cargoExe = $null
$cargoCmd = Get-Command cargo.exe -ErrorAction SilentlyContinue
if ($cargoCmd) {
    $cargoExe = $cargoCmd.Source
} else {
    $fallbackCargo = Join-Path $env:USERPROFILE ".cargo\bin\cargo.exe"
    if (Test-Path -LiteralPath $fallbackCargo -PathType Leaf) {
        $cargoExe = $fallbackCargo
        $env:PATH = "$(Join-Path $env:USERPROFILE '.cargo\bin');$env:PATH"
    }
}
if (-not $cargoExe) {
    throw "cargo.exe not found. Install Rust MSVC toolchain (x86_64-pc-windows-msvc) first."
}

if ($TargetDir) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    $env:CARGO_TARGET_DIR = [System.IO.Path]::GetFullPath($TargetDir)
}

$env:TAURI_CONFIG = Get-Content -Raw -Encoding UTF8 $tauriConfPath

$sourceSha = "unknown"
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if ($gitCmd) {
    try {
        $shaOut = (& $gitCmd.Source -C $repoRoot rev-parse HEAD 2>$null | Out-String).Trim()
        if ($shaOut -match '^[0-9a-f]{40}$') { $sourceSha = $shaOut }
    } catch {}
}

$confObj = Get-Content -Raw -Encoding UTF8 $tauriConfPath | ConvertFrom-Json
$desktopVersion = if ($confObj.version) { [string]$confObj.version } else { "0.1.0" }

Write-Host "[win-desktop] Repo root       : $repoRoot"
Write-Host "[win-desktop] Source SHA      : $sourceSha"
Write-Host "[win-desktop] Desktop version : $desktopVersion"
Write-Host "[win-desktop] Cargo           : $cargoExe"
Write-Host "[win-desktop] CARGO_TARGET_DIR: $(if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { '<default>' })"
Write-Host "[win-desktop] Output dir      : $OutputDir"

if (-not $SkipTests) {
    Write-Host "[win-desktop] 1/3 Running Rust unit & security tests..."
    & $cargoExe test --manifest-path $manifestPath --bin happy-desktop --features windows-shell
    if ($LASTEXITCODE -ne 0) {
        throw "Rust unit tests failed with exit code $LASTEXITCODE"
    }
}

Write-Host "[win-desktop] 2/3 Building release HappyDesktop.exe (x86_64-pc-windows-msvc)..."
& $cargoExe build --release --manifest-path $manifestPath --bin happy-desktop --features windows-shell
if ($LASTEXITCODE -ne 0) {
    throw "Cargo release build failed with exit code $LASTEXITCODE"
}

$resolvedTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $tauriDir "target" }
$builtExe = Join-Path $resolvedTarget "release\happy-desktop.exe"
if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf)) {
    throw "Expected compiled executable not found at $builtExe"
}

Write-Host "[win-desktop] 3/3 Writing artifact, SHA-256, and manifest..."
$destExe = Join-Path $OutputDir "HappyDesktop.exe"
Copy-Item -LiteralPath $builtExe -Destination $destExe -Force

$fileItem = Get-Item -LiteralPath $destExe
$hashHex = (Get-FileHash -LiteralPath $destExe -Algorithm SHA256).Hash.ToLowerInvariant()
$shaFile = Join-Path $OutputDir "HappyDesktop.exe.sha256"
[System.IO.File]::WriteAllText($shaFile, "$hashHex  HappyDesktop.exe`n", (New-Object System.Text.UTF8Encoding($false)))

$manifestObj = [ordered]@{
    schemaVersion  = 1
    artifact       = "HappyDesktop.exe"
    arch           = "x86_64-pc-windows-msvc"
    desktopVersion = $desktopVersion
    sourceSHA      = $sourceSha
    bytes          = [int64]$fileItem.Length
    sha256         = $hashHex
    builtAt        = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
}
$manifestFile = Join-Path $OutputDir "desktop-build-manifest.json"
[System.IO.File]::WriteAllText(
    $manifestFile,
    (($manifestObj | ConvertTo-Json -Depth 4) + "`n"),
    (New-Object System.Text.UTF8Encoding($false))
)

Write-Host "[win-desktop] DONE:"
Write-Host "  Artifact : $destExe ($([math]::Round($fileItem.Length / 1MB, 2)) MiB)"
Write-Host "  SHA-256  : $hashHex"
Write-Host "  Manifest : $manifestFile"
