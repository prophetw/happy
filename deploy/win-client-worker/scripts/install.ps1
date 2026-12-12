param(
    [string]$InstallDir = "",
    [string]$InstanceName = "default",
    [int]$Port = 18765,
    [string]$RelayUrl = "",
    [string]$RemoteOrigin = "",
    [string]$AndroidApkUrl = "",
    [string]$IosTestFlightUrl = "",
    [string]$ProjectDir = "",
    [string]$WslDistro = "",
    [string]$CaCertPath = "",
    [string]$WorkerID = "",
    [string]$WorkerName = "",
    [switch]$NoOpenBrowser,
    [switch]$NoDesktopShortcut,
    [switch]$SkipStart,
    [switch]$SimulateMissingWsl
)

$ErrorActionPreference = "Stop"

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Content, $enc)
}

function Convert-ToWslPath([string]$WinPath) {
    $trimmed = $WinPath.Trim()
    if ($trimmed.StartsWith("\\")) {
        throw "Unsupported Windows UNC path (drive-letter local path required, e.g. D:\my-project): $WinPath"
    }
    $full = [System.IO.Path]::GetFullPath($trimmed)
    if ($full -match '^([A-Za-z]):\\(.*)$') {
        $drive = $Matches[1].ToLowerInvariant()
        $rest = $Matches[2].Replace('\', '/').TrimEnd('/')
        if ($rest) { return "/mnt/$drive/$rest" }
        return "/mnt/$drive"
    }
    throw "Unsupported Windows path for WSL mapping (drive-letter path required): $WinPath"
}

function Test-LoopbackPortAvailable([int]$CandidatePort) {
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $CandidatePort)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($listener) { $listener.Stop() }
    }
}

function Find-FreeLoopbackPort([int]$PreferredPort) {
    for ($p = $PreferredPort; $p -le [Math]::Min(65535, $PreferredPort + 100); $p++) {
        if (Test-LoopbackPortAvailable $p) { return $p }
    }
    throw "No free loopback port found in range $PreferredPort..$($PreferredPort + 100)."
}

$PackageRoot = Split-Path -Parent $PSScriptRoot
$SafeInstance = ($InstanceName -replace '[^A-Za-z0-9._-]', '_')
if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "HappyClientWorker\$SafeInstance"
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

if (-not $ProjectDir) {
    $ProjectDir = Join-Path $InstallDir "workspace"
}
$ProjectDir = [System.IO.Path]::GetFullPath($ProjectDir)

$hostSanitized = ($env:COMPUTERNAME.ToLowerInvariant() -replace '[^a-z0-9_-]', '-')
if (-not $WorkerID) {
    $WorkerID = "win-$hostSanitized-$SafeInstance"
    if ($WorkerID.Length -gt 64) { $WorkerID = $WorkerID.Substring(0, 64) }
}
if (-not $WorkerName) {
    $WorkerName = "Windows WSL2 Worker ($env:COMPUTERNAME/$SafeInstance)"
}

# Read optional defaults.json (non-secret defaultRelayUrl / defaultRemoteOrigin / mobileDownloads only)
$defaultsPath = Join-Path $PackageRoot "defaults.json"
$pkgDefaults = $null
if (Test-Path $defaultsPath) {
    try { $pkgDefaults = Get-Content -Raw -Encoding UTF8 $defaultsPath | ConvertFrom-Json } catch {}
}

$resolvedRelayPath = if ($pkgDefaults -and $pkgDefaults.relayPath) { "/" + ([string]$pkgDefaults.relayPath).Trim().Trim('/') } else { "/home-relay" }
$resolvedControlPath = if ($pkgDefaults -and $pkgDefaults.controlPath) { "/" + ([string]$pkgDefaults.controlPath).Trim().Trim('/') } else { "/happy-control" }

$rawRelayCandidate = ""
if ($RelayUrl) {
    $rawRelayCandidate = $RelayUrl.Trim()
} elseif ($RemoteOrigin) {
    $rawRelayCandidate = $RemoteOrigin.Trim()
} elseif ($pkgDefaults -and $pkgDefaults.defaultRelayUrl) {
    $rawRelayCandidate = ([string]$pkgDefaults.defaultRelayUrl).Trim()
} elseif ($pkgDefaults -and $pkgDefaults.defaultRemoteOrigin) {
    $rawRelayCandidate = ([string]$pkgDefaults.defaultRemoteOrigin).Trim()
}

$cleanOrigin = ""
$cleanRelayUrl = ""
if ($rawRelayCandidate) {
    $uri = [System.Uri]$rawRelayCandidate
    if (($uri.Scheme -ne "https" -and $uri.Scheme -ne "http") -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw "RelayUrl / RemoteOrigin must be a clean http(s) URL without credentials, query, or fragment: $rawRelayCandidate"
    }
    $cleanOrigin = $uri.GetLeftPart([System.UriPartial]::Authority)
    $pathPart = $uri.AbsolutePath.TrimEnd('/')
    if ($pathPart -and $pathPart -ne "/") {
        $resolvedRelayPath = $pathPart
    }
    $cleanRelayUrl = "$cleanOrigin$resolvedRelayPath"
}

$resolvedAndroidStoreUrl = if ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.androidStoreUrl) {
    [string]$pkgDefaults.mobileDownloads.androidStoreUrl
} else { "https://play.google.com/store/apps/details?id=com.ex3ndr.happy" }
$resolvedIosStoreUrl = if ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.iosStoreUrl) {
    [string]$pkgDefaults.mobileDownloads.iosStoreUrl
} else { "https://apps.apple.com/us/app/happy-claude-code-client/id6748571505" }
$resolvedAndroidApkUrl = if ($AndroidApkUrl) {
    $AndroidApkUrl.Trim()
} elseif ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.androidApkUrl) {
    [string]$pkgDefaults.mobileDownloads.androidApkUrl
} else { "" }
$resolvedIosTestFlightUrl = if ($IosTestFlightUrl) {
    $IosTestFlightUrl.Trim()
} elseif ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.iosTestFlightUrl) {
    [string]$pkgDefaults.mobileDownloads.iosTestFlightUrl
} else { "" }

Write-Host "[1/6] Checking Windows prerequisites (per-user, no admin required)..."
$bundledNode = Join-Path $PackageRoot "runtime-win\node.exe"
$nodeSource = ""
if (Test-Path $bundledNode) {
    $nodeSource = $bundledNode
    $nodeVersion = (& $bundledNode -v).Trim()
    Write-Host "  - Windows Node.js: Bundled ($bundledNode, $nodeVersion) - no system Node required"
} else {
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        throw "Windows Node.js not found (neither bundled runtime-win\node.exe nor node.exe in PATH)."
    }
    $nodeSource = $nodeCmd.Source
    $nodeVersion = (& $nodeCmd.Source -v).Trim()
    Write-Host "  - Windows Node.js: System ($nodeSource, $nodeVersion)"
}

$wslCmd = if ($SimulateMissingWsl) { $null } else { Get-Command wsl.exe -ErrorAction SilentlyContinue }
if (-not $wslCmd) {
    [Console]::Error.WriteLine("[WSL2 REQUIRED]")
    [Console]::Error.WriteLine("Happy Worker depends on Linux/POSIX semantics and runs inside WSL2 (without modifying system settings automatically).")
    [Console]::Error.WriteLine("No usable WSL2 installation was detected. To continue, please explicitly run in an Administrator PowerShell and reboot once:")
    [Console]::Error.WriteLine("  wsl --install -d Ubuntu-24.04")
    [Console]::Error.WriteLine("Then re-run Install-Happy-Windows.cmd (no administrator rights needed for installation).")
    exit 2
}

if (-not $WslDistro) {
    $rawDistros = & wsl.exe --list --quiet 2>$null
    $distros = @($rawDistros | ForEach-Object { ($_ -replace "`0", "").Trim() } | Where-Object { $_ -and $_ -notlike "docker-desktop*" })
    if ($distros.Count -eq 0) {
        [Console]::Error.WriteLine("[WSL2 DISTRO REQUIRED]")
        [Console]::Error.WriteLine("WSL2 is present, but no Linux distribution (other than docker-desktop) is installed.")
        [Console]::Error.WriteLine("Please explicitly install one (e.g. 'wsl --install -d Ubuntu-24.04'), complete initial Linux user setup, and re-run Install-Happy-Windows.cmd.")
        exit 2
    }
    $WslDistro = $distros[0]
}
Write-Host "  - Target WSL2 distro: $WslDistro"

# Pick preferred or next available free loopback port (reuses existing port if this same instance is already running there)
$chosenPort = $Port
$reusingOwnPort = $false
try {
    $existingHealth = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/local/health" -TimeoutSec 2
    if ($existingHealth.ok -and $existingHealth.instanceName -eq $SafeInstance) {
        $reusingOwnPort = $true
    }
} catch {}
if (-not $reusingOwnPort -and -not (Test-LoopbackPortAvailable $Port)) {
    $chosenPort = Find-FreeLoopbackPort ($Port + 1)
    Write-Host "  - Port $Port is busy; auto-selected free loopback port: $chosenPort"
} else {
    Write-Host "  - Local loopback port: $chosenPort"
}

$wslOpsSh = Convert-ToWslPath (Join-Path $PackageRoot "scripts\wsl-ops.sh")
$wslHome = (& wsl.exe -d $WslDistro --exec /bin/bash $wslOpsSh home).Trim()
if (-not $wslHome -or -not $wslHome.StartsWith('/')) {
    throw "Failed to resolve Linux HOME inside WSL2 distro '$WslDistro'."
}
$wslBase = "$wslHome/.local/share/happy-win-client/$SafeInstance"
$wslRuntimeDir = "$wslBase/runtime"
$wslStateDir = "$wslBase/state"

Write-Host "[2/6] Installing Happy Client files to $InstallDir..."
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path $ProjectDir -Force | Out-Null

function Copy-TreeSafe([string]$Src, [string]$Dst) {
    New-Item -ItemType Directory -Path $Dst -Force | Out-Null
    # robocopy natively handles Windows paths exceeding MAX_PATH (260 chars) such as Expo web font assets
    & robocopy.exe $Src $Dst /MIR /NFL /NDL /NJH /NJS /NC /NS /NP | Out-Null
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
        throw "Failed to copy $Src to $Dst (robocopy exit code $rc)"
    }
}

foreach ($folder in @("web", "launcher", "scripts", "runtime-win")) {
    $src = Join-Path $PackageRoot $folder
    if (-not (Test-Path $src)) { continue }
    $dst = Join-Path $InstallDir $folder
    Copy-TreeSafe $src $dst
}
foreach ($file in @("VERSION", "README-WINDOWS.md", "defaults.json")) {
    $src = Join-Path $PackageRoot $file
    if (Test-Path $src) { Copy-Item -Force $src (Join-Path $InstallDir $file) }
}

Write-Host "[3/6] Unpacking self-contained Linux x64 Worker runtime into WSL2 ext4 ($wslRuntimeDir)..."
$runtimeArchiveWin = Join-Path $PackageRoot "worker-runtime-linux-x64.tar.gz"
if (-not (Test-Path $runtimeArchiveWin)) {
    throw "Missing worker-runtime-linux-x64.tar.gz in package directory: $PackageRoot"
}
$runtimeArchiveWsl = Convert-ToWslPath $runtimeArchiveWin
& wsl.exe -d $WslDistro --exec /bin/bash $wslOpsSh unpack $wslBase $wslStateDir $wslRuntimeDir $runtimeArchiveWsl
if ($LASTEXITCODE -ne 0) {
    throw "Failed to unpack Worker runtime inside WSL2 ($WslDistro)."
}

Write-Host "[4/6] Writing local configuration (no credentials stored in package)..."
$wslProjectDir = Convert-ToWslPath $ProjectDir
$wslCaCertPath = ""
if ($CaCertPath) {
    $CaCertPath = [System.IO.Path]::GetFullPath($CaCertPath)
    $wslCaCertPath = Convert-ToWslPath $CaCertPath
}
$configPath = Join-Path $InstallDir "config.json"
$configObj = [ordered]@{
    version                = 1
    instanceName           = $SafeInstance
    port                   = $chosenPort
    remoteOrigin           = $cleanOrigin
    relayPath              = $resolvedRelayPath
    controlPath            = $resolvedControlPath
    proxyMode              = "local-proxy"
    caCertPath             = $CaCertPath
    wslCaCertPath          = $wslCaCertPath
    wslDistro              = $WslDistro
    wslBaseDir             = $wslBase
    wslRuntimeDir          = $wslRuntimeDir
    wslStateDir            = $wslStateDir
    workerID               = $WorkerID
    workerName             = $WorkerName
    projectID              = "win-trial-project"
    windowsProjectDir      = $ProjectDir
    wslProjectDir          = $wslProjectDir
    relayURL               = $cleanRelayUrl
    controlEndpoint        = if ($cleanOrigin) { "$cleanOrigin$resolvedControlPath/v1" } else { "" }
    mobileDownloads        = [ordered]@{
        androidStoreUrl  = $resolvedAndroidStoreUrl
        androidApkUrl    = $resolvedAndroidApkUrl
        iosStoreUrl      = $resolvedIosStoreUrl
        iosTestFlightUrl = $resolvedIosTestFlightUrl
    }
    exportRegistrationPath = Convert-ToWslPath (Join-Path $InstallDir "worker-registration.json")
    exportStatusPath       = Convert-ToWslPath (Join-Path $InstallDir "worker-status.json")
    exportEnrollmentPath   = Convert-ToWslPath (Join-Path $InstallDir "worker-enrollment.json")
    model                  = "gpt-6.1-sol"
}
Write-Utf8NoBom $configPath ($configObj | ConvertTo-Json -Depth 6)

Write-Host "[5/6] Initializing isolated Worker Ed25519 identity inside WSL2 ext4..."
$wslConfigPath = Convert-ToWslPath $configPath
if ($wslCaCertPath) {
    $initOut = & wsl.exe -d $WslDistro -- env "NODE_EXTRA_CA_CERTS=$wslCaCertPath" "$wslRuntimeDir/node/bin/node" "$wslRuntimeDir/worker-bootstrap.mjs" init --config "$wslConfigPath" 2>&1
} else {
    $initOut = & wsl.exe -d $WslDistro -- "$wslRuntimeDir/node/bin/node" "$wslRuntimeDir/worker-bootstrap.mjs" init --config "$wslConfigPath" 2>&1
}
if ($LASTEXITCODE -ne 0) {
    throw "Worker identity init failed: $initOut"
}
Write-Host "  $initOut"

Write-Host "[6/6] Creating Windows launch & management entrypoints..."
$startCmd = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\start.ps1`" -InstallDir `"%~dp0.`" %*`r`n"
$stopCmd  = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\stop.ps1`" -InstallDir `"%~dp0.`" %*`r`n"
$statusCmd = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\status.ps1`" -InstallDir `"%~dp0.`" %*`r`nif `"%HAPPY_NON_INTERACTIVE%`"==""`" pause`r`n"
$openWebCmd = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\start.ps1`" -InstallDir `"%~dp0.`" -OpenBrowser`r`n"
$uninstallCmd = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\uninstall.ps1`" -InstallDir `"%~dp0.`" %*`r`n"

Write-Utf8NoBom (Join-Path $InstallDir "Start-Happy.cmd") $startCmd
Write-Utf8NoBom (Join-Path $InstallDir "Stop-Happy.cmd") $stopCmd
Write-Utf8NoBom (Join-Path $InstallDir "Status-Happy.cmd") $statusCmd
Write-Utf8NoBom (Join-Path $InstallDir "Open-Happy-Web.cmd") $openWebCmd
Write-Utf8NoBom (Join-Path $InstallDir "Uninstall-Happy.cmd") $uninstallCmd

if (-not $NoDesktopShortcut) {
    try {
        $desktop = [Environment]::GetFolderPath("Desktop")
        if ($desktop -and (Test-Path $desktop)) {
            $shell = New-Object -ComObject WScript.Shell
            $lnk = $shell.CreateShortcut((Join-Path $desktop "Happy Client ($SafeInstance).lnk"))
            $lnk.TargetPath = Join-Path $InstallDir "Open-Happy-Web.cmd"
            $lnk.WorkingDirectory = $InstallDir
            $lnk.Description = "Open Happy Web Client ($SafeInstance)"
            $lnk.Save()
        }
    } catch {
        Write-Warning "Desktop shortcut skipped: $($_.Exception.Message)"
    }
}

if (-not $SkipStart) {
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:(-not $NoOpenBrowser)
}

Write-Host ""
Write-Host "Installation complete!"
Write-Host "  InstallDir  : $InstallDir"
Write-Host "  Port        : $chosenPort"
Write-Host "  Web URL     : http://127.0.0.1:$chosenPort/"
Write-Host "  ConnectMob  : http://127.0.0.1:$chosenPort/connect-mobile"
Write-Host "  Setup URL   : http://127.0.0.1:$chosenPort/client-setup"
Write-Host "  Relay URL   : $(if ($cleanRelayUrl) { $cleanRelayUrl } else { '<unconfigured>' })"
Write-Host "  ProjectDir  : $ProjectDir  <->  $wslProjectDir"
Write-Host "  WSL State   : $wslStateDir (ext4, 0700)"
Write-Host "  Registration: $(Join-Path $InstallDir 'worker-registration.json')"
