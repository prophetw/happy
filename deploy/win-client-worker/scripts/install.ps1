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

$explicitInstallDir       = $PSBoundParameters.ContainsKey("InstallDir") -and -not [string]::IsNullOrWhiteSpace($InstallDir)
$explicitInstanceName     = $PSBoundParameters.ContainsKey("InstanceName") -and -not [string]::IsNullOrWhiteSpace($InstanceName)
$explicitPort             = $PSBoundParameters.ContainsKey("Port")
$explicitRelayUrl         = $PSBoundParameters.ContainsKey("RelayUrl")
$explicitRemoteOrigin     = $PSBoundParameters.ContainsKey("RemoteOrigin")
$explicitAndroidApkUrl    = $PSBoundParameters.ContainsKey("AndroidApkUrl")
$explicitIosTestFlightUrl = $PSBoundParameters.ContainsKey("IosTestFlightUrl")
$explicitProjectDir       = $PSBoundParameters.ContainsKey("ProjectDir") -and -not [string]::IsNullOrWhiteSpace($ProjectDir)
$explicitWslDistro        = $PSBoundParameters.ContainsKey("WslDistro") -and -not [string]::IsNullOrWhiteSpace($WslDistro)
$explicitCaCertPath       = $PSBoundParameters.ContainsKey("CaCertPath")
$explicitWorkerID         = $PSBoundParameters.ContainsKey("WorkerID") -and -not [string]::IsNullOrWhiteSpace($WorkerID)
$explicitWorkerName       = $PSBoundParameters.ContainsKey("WorkerName") -and -not [string]::IsNullOrWhiteSpace($WorkerName)

function Write-Utf8NoBomAtomic([string]$Path, [string]$Content) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $tmp = "$Path.$PID.$([Guid]::NewGuid().ToString('N').Substring(0,8)).tmp"
    try {
        [System.IO.File]::WriteAllText($tmp, $Content, $enc)
        if (Test-Path $Path) {
            [System.IO.File]::Copy($tmp, $Path, $true)
            Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        } else {
            [System.IO.File]::Move($tmp, $Path)
        }
    } catch {
        Remove-Item -Force $tmp -ErrorAction SilentlyContinue
        throw
    }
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

function Normalize-PathPrefix([string]$RawPath, [string]$Fallback) {
    $s = if ($RawPath) { $RawPath.Trim() } else { "" }
    if (-not $s) { $s = $Fallback }
    $cleaned = "/" + $s.Trim('/')
    if ($cleaned -eq "/") { return $Fallback }
    if ($cleaned -notmatch '^/[A-Za-z0-9._/-]+$') {
        throw "Invalid URL path prefix: $RawPath"
    }
    return $cleaned
}

function Parse-CleanRelayInput([string]$RawValue, [string]$FallbackRelayPath) {
    $trimmed = if ($RawValue) { $RawValue.Trim() } else { "" }
    if (-not $trimmed) {
        return [ordered]@{
            origin    = ""
            relayPath = (Normalize-PathPrefix $FallbackRelayPath "/home-relay")
            relayURL  = ""
            hasPath   = $false
        }
    }
    $uri = [System.Uri]$trimmed
    if (($uri.Scheme -ne "https" -and $uri.Scheme -ne "http") -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) {
        throw "RelayUrl / RemoteOrigin must be a clean http(s) URL without credentials, query, or fragment: $RawValue"
    }
    $origin = $uri.GetLeftPart([System.UriPartial]::Authority)
    $pathPart = $uri.AbsolutePath.TrimEnd('/')
    $hasPath = [bool]($pathPart -and $pathPart -ne "/")
    $relayPath = if ($hasPath) { Normalize-PathPrefix $pathPart "/home-relay" } else { Normalize-PathPrefix $FallbackRelayPath "/home-relay" }
    return [ordered]@{
        origin    = $origin
        relayPath = $relayPath
        relayURL  = "$origin$relayPath"
        hasPath   = $hasPath
    }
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

function Get-NormalizedDirPrefix([string]$DirPath) {
    return ([System.IO.Path]::GetFullPath($DirPath).TrimEnd('\') + '\')
}

function Inspect-TargetInstallProcesses([string]$TargetInstallDir) {
    $dirPrefix = Get-NormalizedDirPrefix $TargetInstallDir
    $serverScript = [System.IO.Path]::GetFullPath((Join-Path $TargetInstallDir "launcher\server.mjs"))
    $configFile = [System.IO.Path]::GetFullPath((Join-Path $TargetInstallDir "config.json"))
    $pidFile = Join-Path $TargetInstallDir "launcher.pid"
    $recordedPid = $null
    if (Test-Path $pidFile) {
        $rawPid = (Get-Content -Raw -ErrorAction SilentlyContinue $pidFile)
        if ($rawPid -and ($rawPid.Trim() -match '^\d+$')) {
            $recordedPid = [int]$rawPid.Trim()
        }
    }

    $launcherProcs = @()
    $otherDirProcs = @()
    $allProcs = @()
    try {
        $allProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    } catch {
        $allProcs = @()
    }

    foreach ($proc in $allProcs) {
        if ([int]$proc.ProcessId -eq $PID) { continue }
        $exe = if ($proc.ExecutablePath) { [string]$proc.ExecutablePath } else { "" }
        $cmd = if ($proc.CommandLine) { [string]$proc.CommandLine } else { "" }
        $exeUnderDir = ($exe.Length -gt 0 -and $exe.StartsWith($dirPrefix, [System.StringComparison]::OrdinalIgnoreCase))
        $cmdTargetsLauncher = (
            ($cmd.IndexOf($serverScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or
            (($cmd.IndexOf("server.mjs", [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -and ($cmd.IndexOf($configFile, [System.StringComparison]::OrdinalIgnoreCase) -ge 0))
        )
        $isRecordedLauncher = ($null -ne $recordedPid -and [int]$proc.ProcessId -eq $recordedPid -and ($exeUnderDir -or $cmdTargetsLauncher))

        if ($isRecordedLauncher -or ($cmdTargetsLauncher -and ($exeUnderDir -or ($proc.Name -ieq "node.exe")))) {
            $launcherProcs += [PSCustomObject]@{
                ProcessId      = [int]$proc.ProcessId
                Name           = [string]$proc.Name
                ExecutablePath = $exe
                CommandLine    = $cmd
            }
        } elseif ($exeUnderDir) {
            $otherDirProcs += [PSCustomObject]@{
                ProcessId      = [int]$proc.ProcessId
                Name           = [string]$proc.Name
                ExecutablePath = $exe
                CommandLine    = $cmd
            }
        }
    }

    return [PSCustomObject]@{
        LauncherProcesses = @($launcherProcs)
        OtherDirProcesses = @($otherDirProcs)
        RecordedPid       = $recordedPid
    }
}

function Test-FileUnlockedForWrite([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $true }
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
        return $true
    } catch {
        return $false
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

function Get-LockedInstallFiles([string]$TargetInstallDir) {
    $candidates = @(
        (Join-Path $TargetInstallDir "runtime-win\node.exe"),
        (Join-Path $TargetInstallDir "launcher\server.mjs"),
        (Join-Path $TargetInstallDir "config.json"),
        (Join-Path $TargetInstallDir "VERSION"),
        (Join-Path $TargetInstallDir "web\index.html")
    )
    $locked = @()
    foreach ($file in $candidates) {
        if (-not (Test-FileUnlockedForWrite $file)) {
            $locked += $file
        }
    }
    return @($locked)
}

function Copy-TreeSafe([string]$Src, [string]$Dst) {
    New-Item -ItemType Directory -Path $Dst -Force | Out-Null
    # robocopy handles paths > MAX_PATH (260 chars); bound retries/wait so locked files fail fast instead of hanging.
    $output = & robocopy.exe $Src $Dst /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
        $detail = ($output | ForEach-Object { [string]$_ } | Where-Object { $_.Trim() } | Select-Object -First 8) -join " | "
        throw "Failed to copy '$Src' to '$Dst' (robocopy exit code $rc). $detail"
    }
}

function Copy-BackupTree([string]$Src, [string]$Dst) {
    if (-not (Test-Path $Src)) { return }
    Copy-TreeSafe $Src $Dst
}

$PackageRoot = Split-Path -Parent $PSScriptRoot
$initialSafeInstance = ($InstanceName -replace '[^A-Za-z0-9._-]', '_')
if (-not $explicitInstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "HappyClientWorker\$initialSafeInstance"
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

# Read optional defaults.json (non-secret defaultRelayUrl / defaultRemoteOrigin / mobileDownloads only)
$defaultsPath = Join-Path $PackageRoot "defaults.json"
$pkgDefaults = $null
if (Test-Path $defaultsPath) {
    try { $pkgDefaults = Get-Content -Raw -Encoding UTF8 $defaultsPath | ConvertFrom-Json } catch {}
}

# Detect & validate existing installation config BEFORE modifying anything
$configPath = Join-Path $InstallDir "config.json"
$hasExistingConfig = Test-Path -LiteralPath $configPath -PathType Leaf
$existingConfig = $null
if ($hasExistingConfig) {
    try {
        $rawExisting = Get-Content -Raw -Encoding UTF8 $configPath
        $existingConfig = $rawExisting | ConvertFrom-Json
        if ($null -eq $existingConfig -or -not ($existingConfig -is [PSCustomObject])) {
            throw "config.json root must be a JSON object."
        }
    } catch {
        throw "Refusing to overwrite unreadable existing config '$configPath': $($_.Exception.Message). Please inspect or back up config.json before upgrading."
    }
}

# Resolve effective instance name (preserve existing unless explicitly overridden)
if ($explicitInstanceName) {
    $SafeInstance = ($InstanceName -replace '[^A-Za-z0-9._-]', '_')
} elseif ($hasExistingConfig -and $existingConfig.instanceName -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.instanceName)) {
    $SafeInstance = (([string]$existingConfig.instanceName) -replace '[^A-Za-z0-9._-]', '_')
} else {
    $SafeInstance = $initialSafeInstance
}

# Resolve effective Port (preserve existing unless explicitly overridden)
$preferredPort = $Port
if (-not $explicitPort -and $hasExistingConfig -and $null -ne $existingConfig.port) {
    $parsedExistingPort = 0
    if ([int]::TryParse([string]$existingConfig.port, [ref]$parsedExistingPort) -and $parsedExistingPort -ge 1024 -and $parsedExistingPort -le 65535) {
        $preferredPort = $parsedExistingPort
    }
}
if ($preferredPort -lt 1024 -or $preferredPort -gt 65535) {
    throw "Port must be an integer between 1024 and 65535 (got $preferredPort)."
}

# Resolve effective ProjectDir (preserve existing unless explicitly overridden)
if ($explicitProjectDir) {
    $ProjectDir = [System.IO.Path]::GetFullPath($ProjectDir)
} elseif ($hasExistingConfig -and $existingConfig.windowsProjectDir -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.windowsProjectDir)) {
    $ProjectDir = [System.IO.Path]::GetFullPath([string]$existingConfig.windowsProjectDir)
} else {
    $ProjectDir = [System.IO.Path]::GetFullPath((Join-Path $InstallDir "workspace"))
}
# Validate Windows->WSL project path up-front before touching disk
$wslProjectDir = Convert-ToWslPath $ProjectDir

# Resolve WorkerID & WorkerName (preserve existing unless explicitly overridden)
$hostSanitized = ($env:COMPUTERNAME.ToLowerInvariant() -replace '[^a-z0-9_-]', '-')
if ($explicitWorkerID) {
    $resolvedWorkerID = $WorkerID.Trim()
} elseif ($hasExistingConfig -and $existingConfig.workerID -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.workerID)) {
    $resolvedWorkerID = ([string]$existingConfig.workerID).Trim()
} else {
    $resolvedWorkerID = "win-$hostSanitized-$SafeInstance"
    if ($resolvedWorkerID.Length -gt 64) { $resolvedWorkerID = $resolvedWorkerID.Substring(0, 64) }
}
if ($explicitWorkerName) {
    $resolvedWorkerName = $WorkerName.Trim()
} elseif ($hasExistingConfig -and $existingConfig.workerName -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.workerName)) {
    $resolvedWorkerName = ([string]$existingConfig.workerName).Trim()
} else {
    $resolvedWorkerName = "Windows WSL2 Worker ($env:COMPUTERNAME/$SafeInstance)"
}

$resolvedProjectID = if ($hasExistingConfig -and $existingConfig.projectID -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.projectID)) {
    ([string]$existingConfig.projectID).Trim()
} else { "win-trial-project" }

$resolvedModel = if ($hasExistingConfig -and $existingConfig.model -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.model)) {
    ([string]$existingConfig.model).Trim()
} else { "gpt-6.1-sol" }

# Resolve CaCertPath (preserve existing unless explicitly overridden; explicit "" clears)
if ($explicitCaCertPath) {
    $resolvedCaCertPath = $CaCertPath.Trim()
} elseif ($hasExistingConfig -and $null -ne $existingConfig.caCertPath) {
    $resolvedCaCertPath = ([string]$existingConfig.caCertPath).Trim()
} else {
    $resolvedCaCertPath = ""
}
$wslCaCertPath = ""
if ($resolvedCaCertPath) {
    $resolvedCaCertPath = [System.IO.Path]::GetFullPath($resolvedCaCertPath)
    if (-not (Test-Path -LiteralPath $resolvedCaCertPath -PathType Leaf)) {
        throw "Custom CA certificate file not found: $resolvedCaCertPath"
    }
    $wslCaCertPath = Convert-ToWslPath $resolvedCaCertPath
}

# Resolve Relay / Control URLs (explicit flags > existing config > package defaults)
$baseRelayPath = if ($hasExistingConfig -and $existingConfig.relayPath) {
    Normalize-PathPrefix ([string]$existingConfig.relayPath) "/home-relay"
} elseif ($pkgDefaults -and $pkgDefaults.relayPath) {
    Normalize-PathPrefix ([string]$pkgDefaults.relayPath) "/home-relay"
} else { "/home-relay" }

$resolvedControlPath = if ($hasExistingConfig -and $existingConfig.controlPath) {
    Normalize-PathPrefix ([string]$existingConfig.controlPath) "/happy-control"
} elseif ($pkgDefaults -and $pkgDefaults.controlPath) {
    Normalize-PathPrefix ([string]$pkgDefaults.controlPath) "/happy-control"
} else { "/happy-control" }

$cleanOrigin = ""
$resolvedRelayPath = $baseRelayPath
$cleanRelayUrl = ""

if ($explicitRelayUrl -and $explicitRemoteOrigin) {
    $parsedRelay = Parse-CleanRelayInput $RelayUrl $baseRelayPath
    $parsedOrigin = Parse-CleanRelayInput $RemoteOrigin $baseRelayPath
    if ($parsedRelay.origin -ne $parsedOrigin.origin -or ($parsedOrigin.hasPath -and $parsedOrigin.relayPath -ne $parsedRelay.relayPath)) {
        throw "Conflicting -RelayUrl ('$RelayUrl') and -RemoteOrigin ('$RemoteOrigin'). Pass only one or matching values."
    }
    $cleanOrigin = $parsedRelay.origin
    $resolvedRelayPath = $parsedRelay.relayPath
    $cleanRelayUrl = $parsedRelay.relayURL
} elseif ($explicitRelayUrl) {
    $parsedRelay = Parse-CleanRelayInput $RelayUrl $baseRelayPath
    $cleanOrigin = $parsedRelay.origin
    $resolvedRelayPath = $parsedRelay.relayPath
    $cleanRelayUrl = $parsedRelay.relayURL
} elseif ($explicitRemoteOrigin) {
    $parsedOrigin = Parse-CleanRelayInput $RemoteOrigin $baseRelayPath
    $cleanOrigin = $parsedOrigin.origin
    $resolvedRelayPath = $parsedOrigin.relayPath
    $cleanRelayUrl = $parsedOrigin.relayURL
} elseif ($hasExistingConfig) {
    $existingRelayRaw = if ($existingConfig.relayURL) { [string]$existingConfig.relayURL } elseif ($existingConfig.remoteOrigin) { [string]$existingConfig.remoteOrigin } else { "" }
    $parsedExisting = Parse-CleanRelayInput $existingRelayRaw $baseRelayPath
    $cleanOrigin = $parsedExisting.origin
    $resolvedRelayPath = $parsedExisting.relayPath
    $cleanRelayUrl = $parsedExisting.relayURL
} else {
    $defaultRaw = if ($pkgDefaults -and $pkgDefaults.defaultRelayUrl) { [string]$pkgDefaults.defaultRelayUrl } elseif ($pkgDefaults -and $pkgDefaults.defaultRemoteOrigin) { [string]$pkgDefaults.defaultRemoteOrigin } else { "" }
    $parsedDefault = Parse-CleanRelayInput $defaultRaw $baseRelayPath
    $cleanOrigin = $parsedDefault.origin
    $resolvedRelayPath = $parsedDefault.relayPath
    $cleanRelayUrl = $parsedDefault.relayURL
}

# Resolve mobileDownloads (explicit > existing > package defaults > official)
$existingMob = if ($hasExistingConfig -and $existingConfig.mobileDownloads) { $existingConfig.mobileDownloads } else { $null }
$resolvedAndroidStoreUrl = if ($existingMob -and $existingMob.androidStoreUrl) {
    [string]$existingMob.androidStoreUrl
} elseif ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.androidStoreUrl) {
    [string]$pkgDefaults.mobileDownloads.androidStoreUrl
} else { "https://play.google.com/store/apps/details?id=com.ex3ndr.happy" }

$resolvedIosStoreUrl = if ($existingMob -and $existingMob.iosStoreUrl) {
    [string]$existingMob.iosStoreUrl
} elseif ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.iosStoreUrl) {
    [string]$pkgDefaults.mobileDownloads.iosStoreUrl
} else { "https://apps.apple.com/us/app/happy-claude-code-client/id6748571505" }

$resolvedAndroidApkUrl = if ($explicitAndroidApkUrl) {
    $AndroidApkUrl.Trim()
} elseif ($existingMob -and $null -ne $existingMob.androidApkUrl) {
    ([string]$existingMob.androidApkUrl).Trim()
} elseif ($pkgDefaults -and $pkgDefaults.mobileDownloads -and $pkgDefaults.mobileDownloads.androidApkUrl) {
    [string]$pkgDefaults.mobileDownloads.androidApkUrl
} else { "" }

$resolvedIosTestFlightUrl = if ($explicitIosTestFlightUrl) {
    $IosTestFlightUrl.Trim()
} elseif ($existingMob -and $null -ne $existingMob.iosTestFlightUrl) {
    ([string]$existingMob.iosTestFlightUrl).Trim()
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

if (-not $explicitWslDistro) {
    if ($hasExistingConfig -and $existingConfig.wslDistro -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.wslDistro)) {
        $WslDistro = ([string]$existingConfig.wslDistro).Trim()
    } else {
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
}
Write-Host "  - Target WSL2 distro: $WslDistro"

$wslOpsSh = Convert-ToWslPath (Join-Path $PackageRoot "scripts\wsl-ops.sh")
$wslHome = (& wsl.exe -d $WslDistro --exec /bin/bash $wslOpsSh home).Trim()
if (-not $wslHome -or -not $wslHome.StartsWith('/')) {
    throw "Failed to resolve Linux HOME inside WSL2 distro '$WslDistro'."
}
$wslBase = if ($hasExistingConfig -and -not $explicitInstanceName -and $existingConfig.wslBaseDir -and ([string]$existingConfig.wslBaseDir).StartsWith('/')) {
    [string]$existingConfig.wslBaseDir
} else {
    "$wslHome/.local/share/happy-win-client/$SafeInstance"
}
$wslRuntimeDir = "$wslBase/runtime"
$wslStateDir = "$wslBase/state"

# Safe upgrade handover: detect target-only processes & locked files BEFORE touching any install files
$wasLauncherRunning = $false
$wasWorkerRunning = $false
$installDirExists = Test-Path -LiteralPath $InstallDir -PathType Container
if ($installDirExists) {
    $procInfo = Inspect-TargetInstallProcesses $InstallDir
    if ($procInfo.OtherDirProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_PROCESS_IN_USE]")
        [Console]::Error.WriteLine("Refusing to overwrite '$InstallDir' because non-launcher process(es) are running from this directory:")
        foreach ($op in $procInfo.OtherDirProcesses) {
            [Console]::Error.WriteLine("  PID=$($op.ProcessId) Name=$($op.Name) Exe=$($op.ExecutablePath) Cmd=$($op.CommandLine)")
        }
        [Console]::Error.WriteLine("No files were modified. Please close the process(es) above and re-run Install-Happy-Windows.cmd.")
        exit 3
    }

    $wStatusRaw = (& wsl.exe -d $WslDistro --exec /bin/bash $wslOpsSh worker-status $wslStateDir 2>$null | Out-String).Trim()
    if ($wStatusRaw -like "RUNNING:*") {
        $wasWorkerRunning = $true
    }
    $wasLauncherRunning = ($procInfo.LauncherProcesses.Count -gt 0)

    if ($wasLauncherRunning -or $wasWorkerRunning) {
        Write-Host "  - Existing running target instance '$SafeInstance' detected (launcher=$wasLauncherRunning, worker=$wasWorkerRunning); stopping target instance safely before upgrade..."
        foreach ($lp in $procInfo.LauncherProcesses) {
            try {
                Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue
                Write-Host "    Stopped target Happy Web Launcher (PID $($lp.ProcessId))"
            } catch {}
        }
        if ($wasLauncherRunning) {
            $waitDeadline = (Get-Date).AddSeconds(8)
            while ((Get-Date) -lt $waitDeadline) {
                $remaining = @((Inspect-TargetInstallProcesses $InstallDir).LauncherProcesses)
                if ($remaining.Count -eq 0) { break }
                Start-Sleep -Milliseconds 200
            }
            $stillRunning = @((Inspect-TargetInstallProcesses $InstallDir).LauncherProcesses)
            if ($stillRunning.Count -gt 0) {
                [Console]::Error.WriteLine("[INSTALL_BLOCKED_STOP_TIMEOUT]")
                [Console]::Error.WriteLine("Target launcher process in '$InstallDir' did not exit within 8 seconds (PIDs: $(($stillRunning | ForEach-Object { $_.ProcessId }) -join ', ')).")
                [Console]::Error.WriteLine("No files were modified. Please run Stop-Happy.cmd or close the process manually, then re-run Install-Happy-Windows.cmd.")
                exit 3
            }
            Remove-Item -Force (Join-Path $InstallDir "launcher.pid") -ErrorAction SilentlyContinue
        }
        if ($wasWorkerRunning) {
            $stopWOut = (& wsl.exe -d $WslDistro --exec /bin/bash $wslOpsSh stop-worker $wslStateDir 2>&1 | Out-String).Trim()
            Write-Host "    Stopped target WSL2 Worker: $stopWOut"
        }
    }

    # Verify target files are genuinely unlocked BEFORE overwriting anything
    $lockedFiles = @()
    $lockDeadline = (Get-Date).AddSeconds(3)
    do {
        $lockedFiles = @(Get-LockedInstallFiles $InstallDir)
        if ($lockedFiles.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $lockDeadline)

    if ($lockedFiles.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_FILE_LOCKED]")
        [Console]::Error.WriteLine("Cannot safely upgrade '$InstallDir' because required file(s) are locked by another process:")
        foreach ($lf in $lockedFiles) {
            [Console]::Error.WriteLine("  LOCKED: $lf")
        }
        if (($wasLauncherRunning -or $wasWorkerRunning) -and (Test-Path (Join-Path $InstallDir "scripts\start.ps1"))) {
            Write-Warning "Attempting to restore previously running instance '$SafeInstance' because upgrade aborted before any file changes..."
            try {
                & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -StartWorker:$wasWorkerRunning | Out-Null
            } catch {
                Write-Warning "Could not automatically restart previous instance: $($_.Exception.Message)"
            }
        }
        [Console]::Error.WriteLine("No files were modified. Close any application holding the locked file(s) above (or run Stop-Happy.cmd) and re-run Install-Happy-Windows.cmd.")
        exit 3
    }
}

# Pick preferred or next available free loopback port
$chosenPort = $preferredPort
if (-not (Test-LoopbackPortAvailable $preferredPort)) {
    if ($explicitPort) {
        if (($wasLauncherRunning -or $wasWorkerRunning) -and (Test-Path (Join-Path $InstallDir "scripts\start.ps1"))) {
            try { & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -StartWorker:$wasWorkerRunning | Out-Null } catch {}
        }
        throw "Requested loopback port $preferredPort is already in use by another process."
    }
    $chosenPort = Find-FreeLoopbackPort ($preferredPort + 1)
    Write-Host "  - Port $preferredPort is busy; auto-selected free loopback port: $chosenPort"
} else {
    Write-Host "  - Local loopback port: $chosenPort"
}

if ($hasExistingConfig) {
    Write-Host "  - Upgrade mode: preserving existing settings from config.json unless explicitly overridden"
}

Write-Host "[2/6] Installing Happy Client files to $InstallDir..."
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path $ProjectDir -Force | Out-Null

# Create rollback backup of existing files before mutating $InstallDir
$rollbackDir = $null
if ($installDirExists -and $hasExistingConfig) {
    $rollbackDir = Join-Path ([System.IO.Path]::GetDirectoryName($InstallDir)) (".happy-upgrade-bak-$SafeInstance-$PID")
    if (Test-Path $rollbackDir) { Remove-Item -Recurse -Force $rollbackDir -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Path $rollbackDir -Force | Out-Null
    foreach ($folder in @("web", "launcher", "scripts", "runtime-win")) {
        $existingSub = Join-Path $InstallDir $folder
        if (Test-Path $existingSub) {
            Copy-BackupTree $existingSub (Join-Path $rollbackDir $folder)
        }
    }
    foreach ($file in @("VERSION", "README-WINDOWS.md", "defaults.json", "config.json")) {
        $existingFile = Join-Path $InstallDir $file
        if (Test-Path $existingFile) {
            Copy-Item -Force $existingFile (Join-Path $rollbackDir $file)
        }
    }
    # Keep a persistent pre-upgrade config backup inside $InstallDir
    Copy-Item -Force $configPath (Join-Path $InstallDir "config.json.bak")
}

try {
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
    $configObj = [ordered]@{
        version                = 1
        instanceName           = $SafeInstance
        port                   = $chosenPort
        remoteOrigin           = $cleanOrigin
        relayPath              = $resolvedRelayPath
        controlPath            = $resolvedControlPath
        proxyMode              = "local-proxy"
        caCertPath             = $resolvedCaCertPath
        wslCaCertPath          = $wslCaCertPath
        wslDistro              = $WslDistro
        wslBaseDir             = $wslBase
        wslRuntimeDir          = $wslRuntimeDir
        wslStateDir            = $wslStateDir
        workerID               = $resolvedWorkerID
        workerName             = $resolvedWorkerName
        projectID              = $resolvedProjectID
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
        model                  = $resolvedModel
    }
    Write-Utf8NoBomAtomic $configPath ($configObj | ConvertTo-Json -Depth 6)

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

    Write-Utf8NoBomAtomic (Join-Path $InstallDir "Start-Happy.cmd") $startCmd
    Write-Utf8NoBomAtomic (Join-Path $InstallDir "Stop-Happy.cmd") $stopCmd
    Write-Utf8NoBomAtomic (Join-Path $InstallDir "Status-Happy.cmd") $statusCmd
    Write-Utf8NoBomAtomic (Join-Path $InstallDir "Open-Happy-Web.cmd") $openWebCmd
    Write-Utf8NoBomAtomic (Join-Path $InstallDir "Uninstall-Happy.cmd") $uninstallCmd
} catch {
    $upgradeErr = $_
    if ($rollbackDir -and (Test-Path $rollbackDir)) {
        Write-Warning "Upgrade failed ($($upgradeErr.Exception.Message)); rolling back '$InstallDir' from pre-upgrade backup..."
        try {
            foreach ($folder in @("web", "launcher", "scripts", "runtime-win")) {
                $bakSub = Join-Path $rollbackDir $folder
                if (Test-Path $bakSub) { Copy-TreeSafe $bakSub (Join-Path $InstallDir $folder) }
            }
            foreach ($file in @("VERSION", "README-WINDOWS.md", "defaults.json", "config.json")) {
                $bakFile = Join-Path $rollbackDir $file
                if (Test-Path $bakFile) { Copy-Item -Force $bakFile (Join-Path $InstallDir $file) }
            }
            if ($wasLauncherRunning -or $wasWorkerRunning) {
                & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -StartWorker:$wasWorkerRunning | Out-Null
            }
        } catch {
            Write-Warning "Rollback encountered an error: $($_.Exception.Message)"
        } finally {
            Remove-Item -Recurse -Force $rollbackDir -ErrorAction SilentlyContinue
        }
    }
    throw $upgradeErr
}

if ($rollbackDir -and (Test-Path $rollbackDir)) {
    Remove-Item -Recurse -Force $rollbackDir -ErrorAction SilentlyContinue
}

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
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:(-not $NoOpenBrowser) -StartWorker:$wasWorkerRunning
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
