param(
    [ValidateSet("", "windows", "wsl2")]
    [string]$RuntimeMode = "",
    [string]$InstallDir = "",
    [string]$InstanceName = "default",
    [int]$Port = 18765,
    [string]$RelayUrl = "",
    [string]$RemoteOrigin = "",
    [string]$FormalWebUrl = "",
    [string]$AndroidApkUrl = "",
    [string]$IosTestFlightUrl = "",
    [string]$ProjectDir = "",
    [string]$WslDistro = "",
    [string]$WslRuntimeArchive = "",
    [string]$WslRuntimeUrl = "",
    [string]$CaCertPath = "",
    [string]$WorkerID = "",
    [string]$WorkerName = "",
    [switch]$DownloadWslRuntime,
    [switch]$AllowLoopbackHttpComponent,
    [switch]$NonInteractive,
    [switch]$OpenConsole,
    [switch]$NoOpenBrowser,
    [switch]$NoDesktopShortcut,
    [switch]$SkipStart,
    [switch]$SimulateMissingWsl
)

$ErrorActionPreference = "Stop"

$explicitRuntimeMode      = $PSBoundParameters.ContainsKey("RuntimeMode") -and -not [string]::IsNullOrWhiteSpace($RuntimeMode)
$explicitInstallDir       = $PSBoundParameters.ContainsKey("InstallDir") -and -not [string]::IsNullOrWhiteSpace($InstallDir)
$explicitInstanceName     = $PSBoundParameters.ContainsKey("InstanceName") -and -not [string]::IsNullOrWhiteSpace($InstanceName)
$explicitPort             = $PSBoundParameters.ContainsKey("Port")
$explicitRelayUrl         = $PSBoundParameters.ContainsKey("RelayUrl")
$explicitRemoteOrigin     = $PSBoundParameters.ContainsKey("RemoteOrigin")
$explicitFormalWebUrl     = $PSBoundParameters.ContainsKey("FormalWebUrl")
$explicitAndroidApkUrl    = $PSBoundParameters.ContainsKey("AndroidApkUrl")
$explicitIosTestFlightUrl = $PSBoundParameters.ContainsKey("IosTestFlightUrl")
$explicitProjectDir       = $PSBoundParameters.ContainsKey("ProjectDir") -and -not [string]::IsNullOrWhiteSpace($ProjectDir)
$explicitWslDistro        = $PSBoundParameters.ContainsKey("WslDistro") -and -not [string]::IsNullOrWhiteSpace($WslDistro)
$explicitCaCertPath       = $PSBoundParameters.ContainsKey("CaCertPath")
$explicitWorkerID         = $PSBoundParameters.ContainsKey("WorkerID") -and -not [string]::IsNullOrWhiteSpace($WorkerID)
$explicitWorkerName       = $PSBoundParameters.ContainsKey("WorkerName") -and -not [string]::IsNullOrWhiteSpace($WorkerName)

$inputRedirected = $false
try { $inputRedirected = [Console]::IsInputRedirected } catch { $inputRedirected = $true }
$isNonInteractive = [bool]($NonInteractive -or ($env:HAPPY_NON_INTERACTIVE -eq "1") -or $inputRedirected)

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

function Assert-CanonicalWindowsDir([string]$WinPath, [string]$Label) {
    $trimmed = if ($WinPath) { $WinPath.Trim() } else { "" }
    if (-not $trimmed) { throw "$Label must not be empty." }
    if ($trimmed.StartsWith("\\")) {
        throw "Unsupported Windows UNC path for $Label (drive-letter local path required, e.g. D:\my-project): $WinPath"
    }
    if ($trimmed -notmatch '^[A-Za-z]:[\\/]') {
        throw "Unsupported Windows path for $Label (drive-letter local path required): $WinPath"
    }
    $full = [System.IO.Path]::GetFullPath($trimmed).TrimEnd('\')
    if ($full -match '^[A-Za-z]:$') {
        throw "$Label cannot be a drive root ($full\); please select a subdirectory."
    }
    return $full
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
    return Inspect-HappyInstanceProcesses $TargetInstallDir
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
        (Join-Path $TargetInstallDir "HappyDesktop.exe"),
        (Join-Path $TargetInstallDir "runtime-win\node.exe"),
        (Join-Path $TargetInstallDir "runtime-win\codex\bin\codex.exe"),
        (Join-Path $TargetInstallDir "worker-win\worker-bootstrap.mjs"),
        (Join-Path $TargetInstallDir "launcher\server.mjs"),
        (Join-Path $TargetInstallDir "config.json"),
        (Join-Path $TargetInstallDir "VERSION")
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
    $output = & robocopy.exe $Src $Dst /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NC /NS /NP 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ge 8) {
        $detail = ($output | ForEach-Object { [string]$_ } | Where-Object { $_.Trim() } | Select-Object -First 8) -join " | "
        throw "Failed to copy '$Src' to '$Dst' (robocopy exit code $rc). $detail"
    }
}

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

function Harden-WindowsPrivateDirAcl([string]$DirPath) {
    $res = Repair-WindowsPrivateStateAcl -DirPath $DirPath -CreateIfMissing
    if (-not $res.ok) {
        $extra = @()
        if ($res.foreignOwnerPaths.Count -gt 0) { $extra += "foreignOwner=$($res.foreignOwnerPaths -join ';')" }
        if ($res.unreadableFiles.Count -gt 0) { $extra += "unreadable=$($res.unreadableFiles -join ';')" }
        throw "Failed to verify/apply NTFS private ACL on '$DirPath' ($($res.code)): $($extra -join ' ')"
    }
    if ($res.repairedFiles -gt 0 -or $res.repairedDirs -gt 0) {
        Write-Host "  - Repaired/hardened NTFS private ACLs safely in-place: $($res.repairedDirs) dir(s), $($res.repairedFiles) file(s) (existing identity/config preserved)"
    }
    if ($res.skippedReparsePoints.Count -gt 0) {
        Write-Warning "Skipped $($res.skippedReparsePoints.Count) reparse point(s) inside '$DirPath' (link targets untouched)."
    }
    return $res.ownerSid
}

function Run-NodeWithOptionalCa([string]$NodeExe, [string[]]$NodeArgs, [string]$CaPath) {
    $hadOld = Test-Path Env:NODE_EXTRA_CA_CERTS
    $oldVal = if ($hadOld) { $env:NODE_EXTRA_CA_CERTS } else { $null }
    $oldEap = $ErrorActionPreference
    try {
        if ($CaPath) { $env:NODE_EXTRA_CA_CERTS = $CaPath }
        $ErrorActionPreference = "Continue"
        $out = & $NodeExe @NodeArgs 2>&1
        $rc = $LASTEXITCODE
        $text = (($out | ForEach-Object { [string]$_ }) -join "`n").Trim()
        return [PSCustomObject]@{ ExitCode = $rc; Output = $text }
    } finally {
        $ErrorActionPreference = $oldEap
        if ($hadOld) { $env:NODE_EXTRA_CA_CERTS = $oldVal }
        else { Remove-Item Env:NODE_EXTRA_CA_CERTS -ErrorAction SilentlyContinue }
    }
}

function Check-WslAvailability([bool]$SimulateMissing, [string]$RequestedDistro) {
    $wslCmd = if ($SimulateMissing) { $null } else { Get-Command wsl.exe -ErrorAction SilentlyContinue }
    if (-not $wslCmd) {
        return [PSCustomObject]@{
            Available = $false
            Reason    = "NO_WSL_EXE"
            Message   = "wsl.exe was not found on this machine."
            Distro    = ""
        }
    }
    $rawDistros = & wsl.exe --list --quiet 2>$null
    $distros = @($rawDistros | ForEach-Object { ($_ -replace "`0", "").Trim() } | Where-Object { $_ -and $_ -notlike "docker-desktop*" })
    if ($distros.Count -eq 0) {
        return [PSCustomObject]@{
            Available = $false
            Reason    = "NO_LINUX_DISTRO"
            Message   = "WSL2 is installed, but no usable Linux distribution (other than docker-desktop) was found."
            Distro    = ""
        }
    }
    if ($RequestedDistro) {
        if ($distros -notcontains $RequestedDistro) {
            return [PSCustomObject]@{
                Available = $false
                Reason    = "DISTRO_NOT_FOUND"
                Message   = "Requested WSL2 distribution '$RequestedDistro' was not found. Available: $($distros -join ', ')."
                Distro    = ""
            }
        }
        return [PSCustomObject]@{ Available = $true; Reason = ""; Message = ""; Distro = $RequestedDistro }
    }
    return [PSCustomObject]@{ Available = $true; Reason = ""; Message = ""; Distro = $distros[0] }
}

function Test-PinnedFileHash([string]$FilePath, [string]$ExpectedSha256, [long]$ExpectedSize) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        return [PSCustomObject]@{ Ok = $false; Code = "NOT_FOUND"; ActualSha256 = ""; ActualSize = 0L }
    }
    $item = Get-Item -LiteralPath $FilePath -ErrorAction Stop
    $actualSize = [long]$item.Length
    $actualSha = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ExpectedSize -gt 0 -and $actualSize -ne $ExpectedSize) {
        return [PSCustomObject]@{ Ok = $false; Code = "SIZE_MISMATCH"; ActualSha256 = $actualSha; ActualSize = $actualSize }
    }
    if ($actualSha -ne $ExpectedSha256.ToLowerInvariant()) {
        return [PSCustomObject]@{ Ok = $false; Code = "CHECKSUM_MISMATCH"; ActualSha256 = $actualSha; ActualSize = $actualSize }
    }
    return [PSCustomObject]@{ Ok = $true; Code = "OK"; ActualSha256 = $actualSha; ActualSize = $actualSize }
}

function Resolve-WslRuntimeComponent(
    [string]$PkgRoot,
    [object]$DefaultsObj,
    [string]$ExplicitArchive,
    [string]$ExplicitUrl,
    [bool]$AllowDownloadDefault,
    [bool]$AllowLoopbackHttp,
    [bool]$NonInteractiveMode,
    [string]$BundledNodeExe,
    [string]$CaCert
) {
    $comp = if ($DefaultsObj -and $DefaultsObj.wsl2Component) { $DefaultsObj.wsl2Component } else { $null }
    $pinnedFilename = if ($comp -and $comp.filename) { [string]$comp.filename } else { "worker-runtime-linux-x64.tar.gz" }
    $pinnedSha256 = if ($comp -and $comp.sha256) { ([string]$comp.sha256).Trim().ToLowerInvariant() } else { "" }
    $pinnedSize = if ($comp -and $null -ne $comp.sizeBytes) { [long]$comp.sizeBytes } else { 0L }
    $pinnedUrl = if ($comp -and $comp.downloadUrl) { ([string]$comp.downloadUrl).Trim() } else { "" }
    $trustedOrigins = @()
    if ($comp -and $comp.trustedOrigins) {
        $trustedOrigins = @($comp.trustedOrigins | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    }
    if (-not $pinnedSha256 -or $pinnedSha256 -notmatch '^[a-f0-9]{64}$') {
        throw "Invalid or missing pinned SHA-256 for WSL2 optional component in defaults.json."
    }

    while ($true) {
        # 1. Local offline archive resolution (explicit flag -> package dir -> parent dir -> legacy name)
        $localCandidate = ""
        if (-not [string]::IsNullOrWhiteSpace($ExplicitArchive)) {
            $localCandidate = [System.IO.Path]::GetFullPath($ExplicitArchive.Trim())
            if (-not (Test-Path -LiteralPath $localCandidate -PathType Leaf)) {
                [Console]::Error.WriteLine("[WSL2_COMPONENT_MISSING] Specified -WslRuntimeArchive not found: $localCandidate")
                return [PSCustomObject]@{ Status = "abort"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 4 }
            }
        } else {
            $parentDir = Split-Path -Parent $PkgRoot
            $searchPaths = @((Join-Path $PkgRoot $pinnedFilename))
            if ($parentDir) {
                $searchPaths += (Join-Path $parentDir $pinnedFilename)
            }
            $searchPaths += (Join-Path $PkgRoot "worker-runtime-linux-x64.tar.gz")
            foreach ($cand in $searchPaths) {
                if (Test-Path -LiteralPath $cand -PathType Leaf) {
                    $localCandidate = $cand
                    break
                }
            }
        }

        if ($localCandidate) {
            Write-Host "  - Verifying local WSL2 component SHA-256: $localCandidate"
            $check = Test-PinnedFileHash $localCandidate $pinnedSha256 $pinnedSize
            if ($check.Ok) {
                Write-Host "  - WSL2 component verified (SHA-256=$($check.ActualSha256.Substring(0,16))..., $($check.ActualSize) bytes)"
                return [PSCustomObject]@{ Status = "ok"; ArchivePath = $localCandidate; CleanupTemp = $false; ExitCode = 0 }
            }
            [Console]::Error.WriteLine("[WSL2_COMPONENT_CHECKSUM_MISMATCH] Refusing corrupted or version-mismatched WSL2 component: $localCandidate")
            [Console]::Error.WriteLine("  Expected SHA-256: $pinnedSha256 (size=$pinnedSize)")
            [Console]::Error.WriteLine("  Actual   SHA-256: $($check.ActualSha256) (size=$($check.ActualSize), code=$($check.Code))")
            if (-not $NonInteractiveMode) {
                $ans = (Read-Host "Component invalid. [W] Switch to Native Windows mode / [A] Abort? [W/a]").Trim().ToLowerInvariant()
                if ($ans -eq "" -or $ans -eq "w" -or $ans -eq "windows") {
                    return [PSCustomObject]@{ Status = "switch_windows"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 0 }
                }
            }
            return [PSCustomObject]@{ Status = "abort"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 4 }
        }

        # 2. On-demand download ONLY when explicit -WslRuntimeUrl OR pinned HTTPS URL + explicit consent
        $targetUrl = ""
        $trustedOrigin = ""
        if (-not [string]::IsNullOrWhiteSpace($ExplicitUrl)) {
            $targetUrl = $ExplicitUrl.Trim()
        } elseif ($pinnedUrl) {
            if ($AllowDownloadDefault) {
                $targetUrl = $pinnedUrl
                if ($trustedOrigins.Count -gt 0) { $trustedOrigin = $trustedOrigins[0] }
            } elseif (-not $NonInteractiveMode) {
                $dlConsent = (Read-Host "Optional WSL2 component '$pinnedFilename' not found locally. Download from '$pinnedUrl' and verify SHA-256? [y/N]").Trim().ToLowerInvariant()
                if ($dlConsent -eq "y" -or $dlConsent -eq "yes") {
                    $targetUrl = $pinnedUrl
                    if ($trustedOrigins.Count -gt 0) { $trustedOrigin = $trustedOrigins[0] }
                }
            }
        }

        if ($targetUrl) {
            $downloader = Join-Path $PkgRoot "scripts\download-component.mjs"
            if (-not (Test-Path -LiteralPath $downloader -PathType Leaf)) {
                throw "Missing component downloader script at '$downloader'."
            }
            $tempDest = Join-Path ([System.IO.Path]::GetTempPath()) "happy-wsl2-$PID-$([Guid]::NewGuid().ToString('N').Substring(0,8))-$pinnedFilename"
            Write-Host "  - Downloading optional WSL2 component on demand from: $targetUrl"
            $dlArgs = @(
                $downloader,
                "--url", $targetUrl,
                "--out", $tempDest,
                "--expected-sha256", $pinnedSha256
            )
            if ($pinnedSize -gt 0) { $dlArgs += @("--expected-size", [string]$pinnedSize) }
            if ($trustedOrigin) { $dlArgs += @("--trusted-origin", $trustedOrigin) }
            if ($AllowLoopbackHttp) { $dlArgs += "--allow-loopback-http" }
            $dlRes = Run-NodeWithOptionalCa $BundledNodeExe $dlArgs $CaCert
            if ($dlRes.ExitCode -eq 0 -and (Test-Path -LiteralPath $tempDest -PathType Leaf)) {
                $recheck = Test-PinnedFileHash $tempDest $pinnedSha256 $pinnedSize
                if ($recheck.Ok) {
                    Write-Host "  - Downloaded WSL2 component verified (SHA-256=$($recheck.ActualSha256.Substring(0,16))..., $($recheck.ActualSize) bytes)"
                    return [PSCustomObject]@{ Status = "ok"; ArchivePath = $tempDest; CleanupTemp = $true; ExitCode = 0 }
                }
                Remove-Item -Force $tempDest -ErrorAction SilentlyContinue
                [Console]::Error.WriteLine("[WSL2_COMPONENT_CHECKSUM_MISMATCH] Post-download verification failed for '$targetUrl'.")
            } else {
                Remove-Item -Force $tempDest -ErrorAction SilentlyContinue
                if ($dlRes.ExitCode -eq 11) {
                    [Console]::Error.WriteLine("[WSL2_COMPONENT_CHECKSUM_MISMATCH] Downloaded WSL2 component failed SHA-256 / size check and was deleted: $($dlRes.Output)")
                } else {
                    [Console]::Error.WriteLine("[WSL2_COMPONENT_DOWNLOAD_FAILED] Could not download optional WSL2 component: $($dlRes.Output)")
                }
            }
            if (-not $NonInteractiveMode) {
                $retryAns = (Read-Host "WSL2 component download/verification failed. [R]etry / [W] Switch to Native Windows / [A] Abort? [r/w/A]").Trim().ToLowerInvariant()
                if ($retryAns -eq "r" -or $retryAns -eq "retry") { continue }
                if ($retryAns -eq "w" -or $retryAns -eq "windows") {
                    return [PSCustomObject]@{ Status = "switch_windows"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 0 }
                }
            }
            return [PSCustomObject]@{ Status = "abort"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 4 }
        }

        # 3. Missing component with no offline file and no explicit download URL/consent
        [Console]::Error.WriteLine("[WSL2_COMPONENT_MISSING] Optional WSL2 Linux runtime component is not bundled in the slim Native Windows ZIP.")
        [Console]::Error.WriteLine("  Expected file   : $pinnedFilename")
        [Console]::Error.WriteLine("  Pinned SHA-256  : $pinnedSha256")
        [Console]::Error.WriteLine("  Offline option  : Place '$pinnedFilename' next to the unzipped 'happy-win' folder or pass -WslRuntimeArchive <path>")
        [Console]::Error.WriteLine("  On-demand option: Pass -WslRuntimeUrl <https-url> (SHA-256 verified before unpack)")
        [Console]::Error.WriteLine("  Native option   : Re-run with -RuntimeMode windows (default, full offline, no WSL2 required)")
        if (-not $NonInteractiveMode) {
            $ans = (Read-Host "Switch explicitly to Native Windows mode (no WSL2 component needed)? [Y/n]").Trim().ToLowerInvariant()
            if ($ans -eq "" -or $ans -eq "y" -or $ans -eq "yes") {
                return [PSCustomObject]@{ Status = "switch_windows"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 0 }
            }
        }
        return [PSCustomObject]@{ Status = "abort"; ArchivePath = ""; CleanupTemp = $false; ExitCode = 4 }
    }
}

$PackageRoot = Split-Path -Parent $PSScriptRoot
$initialSafeInstance = ($InstanceName -replace '[^A-Za-z0-9._-]', '_')
if (-not $explicitInstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "HappyClientWorker\$initialSafeInstance"
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)

# Read optional defaults.json (non-secret defaultRelayUrl / mobileDownloads only)
$defaultsPath = Join-Path $PackageRoot "defaults.json"
$pkgDefaults = $null
if (Test-Path $defaultsPath) {
    try { $pkgDefaults = Get-Content -Raw -Encoding UTF8 $defaultsPath | ConvertFrom-Json } catch {}
}

# Detect existing installation config if reinstalling into the same directory
$configPath = Join-Path $InstallDir "config.json"
$hasExistingConfig = Test-Path -LiteralPath $configPath -PathType Leaf
# The unpacked console shortcut must not reinstall or restart an existing instance.
# With no installation, continue through the normal first-run wizard.
if ($OpenConsole -and $hasExistingConfig) {
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenConsole -LauncherOnly
    return
}
$existingConfig = $null
if ($hasExistingConfig) {
    try {
        $rawExisting = Get-Content -Raw -Encoding UTF8 $configPath
        $existingConfig = $rawExisting | ConvertFrom-Json
        if ($null -eq $existingConfig -or -not ($existingConfig -is [PSCustomObject])) {
            throw "config.json root must be a JSON object."
        }
    } catch {
        throw "Refusing to overwrite unreadable existing config '$configPath': $($_.Exception.Message)"
    }
}

$existingMode = ""
if ($hasExistingConfig) {
    if ($existingConfig.runtimeMode -eq "windows" -or $existingConfig.runtimeMode -eq "wsl2") {
        $existingMode = [string]$existingConfig.runtimeMode
    } elseif ($existingConfig.wslDistro -and $existingConfig.wslRuntimeDir) {
        $existingMode = "wsl2"
    }
}

# Step 0: Resolve RuntimeMode (preserve upgrades, new installs default to native Windows)
$resolvedRuntimeMode = ""
if ($explicitRuntimeMode) {
    $resolvedRuntimeMode = $RuntimeMode.ToLowerInvariant()
} elseif ($existingMode) {
    $resolvedRuntimeMode = $existingMode
} else {
    $resolvedRuntimeMode = "windows"
}

if ($existingMode -and $existingMode -ne $resolvedRuntimeMode) {
    Write-Warning "Switching runtime mode for instance '$InstallDir': $existingMode -> $resolvedRuntimeMode."
    Write-Warning "Each runtime mode uses its own private state and local executor environment; existing mode processes will be stopped cleanly to prevent concurrent conflicts."
}

# Only check WSL2 prerequisites when WSL2 mode is explicitly chosen
$resolvedWslDistro = ""
if ($resolvedRuntimeMode -eq "wsl2") {
    $requestedDistro = ""
    if ($explicitWslDistro) {
        $requestedDistro = $WslDistro.Trim()
    } elseif ($hasExistingConfig -and $existingConfig.wslDistro -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.wslDistro)) {
        $requestedDistro = ([string]$existingConfig.wslDistro).Trim()
    }
    $wslCheck = Check-WslAvailability $SimulateMissingWsl $requestedDistro
    if (-not $wslCheck.Available) {
        [Console]::Error.WriteLine("[WSL2_UNAVAILABLE] $($wslCheck.Message)")
        [Console]::Error.WriteLine("Happy installer will NOT auto-enable WSL2, request admin rights, or silently fall back.")
        if (-not $isNonInteractive) {
            $fallbackAnswer = (Read-Host "Switch to Native Windows mode (no WSL2 required) and continue? [Y/n]").Trim().ToLowerInvariant()
            if ($fallbackAnswer -eq "" -or $fallbackAnswer -eq "y" -or $fallbackAnswer -eq "yes") {
                $resolvedRuntimeMode = "windows"
                Write-Host "Switched explicitly to Native Windows mode."
            } else {
                [Console]::Error.WriteLine("Cancelled. To use WSL2 mode, manually install a Linux distro (e.g. 'wsl --install -d Ubuntu-24.04') or re-run with -RuntimeMode windows.")
                exit 2
            }
        } else {
            [Console]::Error.WriteLine("Non-interactive WSL2 install aborted. Use '-RuntimeMode windows' (default, no WSL2 needed) or install WSL2 manually first.")
            exit 2
        }
    } else {
        $resolvedWslDistro = $wslCheck.Distro
    }
}

Write-Host "[1/6] Checking prerequisites for runtime mode '$resolvedRuntimeMode' (per-user, no admin required)..."
$bundledNode = Join-Path $PackageRoot "runtime-win\node.exe"
if (-not (Test-Path -LiteralPath $bundledNode -PathType Leaf)) {
    throw "Bundled Windows Node.js missing at '$bundledNode'. Complete package is required."
}
$nodeVersion = (& $bundledNode -v).Trim()
Write-Host "  - Runtime Mode  : $resolvedRuntimeMode"
Write-Host "  - Bundled Node  : $bundledNode ($nodeVersion) - no system Node.js required"

# Pre-resolve custom CA path early so on-demand optional WSL2 component download honors it too
$earlyCaPath = ""
if ($explicitCaCertPath) {
    $earlyCaPath = $CaCertPath.Trim()
} elseif ($hasExistingConfig -and $null -ne $existingConfig.caCertPath) {
    $earlyCaPath = ([string]$existingConfig.caCertPath).Trim()
}
if ($earlyCaPath) {
    $earlyCaPath = [System.IO.Path]::GetFullPath($earlyCaPath)
    if (-not (Test-Path -LiteralPath $earlyCaPath -PathType Leaf)) {
        throw "Custom CA certificate file not found: $earlyCaPath"
    }
}

# For WSL2 mode, resolve and SHA-256 verify the optional WSL2 runtime component BEFORE mutating any files or services
$verifiedWslRuntimeArchive = ""
$cleanupTempWslArchive = $false
if ($resolvedRuntimeMode -eq "wsl2") {
    Write-Host "  - WSL2 Distro   : $resolvedWslDistro"
    $compResult = Resolve-WslRuntimeComponent `
        -PkgRoot $PackageRoot `
        -DefaultsObj $pkgDefaults `
        -ExplicitArchive $WslRuntimeArchive `
        -ExplicitUrl $WslRuntimeUrl `
        -AllowDownloadDefault ([bool]$DownloadWslRuntime) `
        -AllowLoopbackHttp ([bool]$AllowLoopbackHttpComponent) `
        -NonInteractiveMode $isNonInteractive `
        -BundledNodeExe $bundledNode `
        -CaCert $earlyCaPath
    if ($compResult.Status -eq "switch_windows") {
        $resolvedRuntimeMode = "windows"
        $resolvedWslDistro = ""
        Write-Host "  - Switched explicitly to Native Windows mode."
    } elseif ($compResult.Status -ne "ok") {
        exit ([int]$compResult.ExitCode)
    } else {
        $verifiedWslRuntimeArchive = [string]$compResult.ArchivePath
        $cleanupTempWslArchive = [bool]$compResult.CleanupTemp
    }
}

if ($resolvedRuntimeMode -eq "windows") {
    $bundledWorkerTar = Join-Path $PackageRoot "worker-runtime-win-x64.tar.gz"
    $bundledWorkerDir = Join-Path $PackageRoot "worker-win"
    $bundledBootstrap = Join-Path $bundledWorkerDir "worker-bootstrap.mjs"
    if (-not (Test-Path -LiteralPath $bundledWorkerTar -PathType Leaf) -and -not (Test-Path -LiteralPath $bundledBootstrap -PathType Leaf)) {
        throw "Bundled Windows Worker runtime missing (expected worker-runtime-win-x64.tar.gz or worker-win\worker-bootstrap.mjs)."
    }
    $bundledCodex = Join-Path $PackageRoot "runtime-win\codex\bin\codex.exe"
    if (Test-Path -LiteralPath $bundledCodex -PathType Leaf) {
        Write-Host "  - Bundled Codex : $bundledCodex (portable Windows x64)"
    } else {
        Write-Warning "Bundled Windows codex.exe not found at '$bundledCodex'; only locally installed CLIs will be available."
    }
}

# Resolve effective instance name
if ($explicitInstanceName) {
    $SafeInstance = ($InstanceName -replace '[^A-Za-z0-9._-]', '_')
} elseif ($hasExistingConfig -and $existingConfig.instanceName -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.instanceName)) {
    $SafeInstance = (([string]$existingConfig.instanceName) -replace '[^A-Za-z0-9._-]', '_')
} else {
    $SafeInstance = $initialSafeInstance
}

# Resolve Port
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

# Resolve ProjectDir
if ($explicitProjectDir) {
    $ProjectDir = Assert-CanonicalWindowsDir $ProjectDir "ProjectDir"
} elseif ($hasExistingConfig -and $existingConfig.windowsProjectDir -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.windowsProjectDir)) {
    $ProjectDir = Assert-CanonicalWindowsDir ([string]$existingConfig.windowsProjectDir) "ProjectDir"
} elseif ($hasExistingConfig -and $existingConfig.wslProjectDir -and ([string]$existingConfig.wslProjectDir).Trim() -match '^/mnt/([A-Za-z])/(.+)$') {
    $oldDrive = $matches[1].ToUpperInvariant()
    $oldRest = ($matches[2] -replace '/', '\')
    $ProjectDir = Assert-CanonicalWindowsDir ("${oldDrive}:\$oldRest") "ProjectDir"
} else {
    # Fresh installs always use the instance workspace, never the unpacked ZIP/download folder.
    $ProjectDir = Assert-CanonicalWindowsDir (Join-Path $InstallDir "workspace") "ProjectDir"
}

$wslProjectDir = ""
if ($resolvedRuntimeMode -eq "wsl2") {
    $wslProjectDir = Convert-ToWslPath $ProjectDir
}

# Resolve WorkerID & WorkerName
$hostSanitized = ($env:COMPUTERNAME.ToLowerInvariant() -replace '[^a-z0-9_-]', '-')
if ($explicitWorkerID) {
    $resolvedWorkerID = $WorkerID.Trim()
} elseif ($hasExistingConfig -and $existingMode -eq $resolvedRuntimeMode -and $existingConfig.workerID -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.workerID)) {
    $resolvedWorkerID = ([string]$existingConfig.workerID).Trim()
} else {
    $prefix = if ($resolvedRuntimeMode -eq "wsl2") { "wsl" } else { "win" }
    $resolvedWorkerID = "$prefix-$hostSanitized-$SafeInstance"
    if ($resolvedRuntimeMode -eq 'windows') {
        # A fresh profile on the same PC must never reuse another user's Control registration.
        $resolvedWorkerID = $resolvedWorkerID.Substring(0, [Math]::Min(51, $resolvedWorkerID.Length)) + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    } elseif ($resolvedWorkerID.Length -gt 64) { $resolvedWorkerID = $resolvedWorkerID.Substring(0, 64) }
}
if ($explicitWorkerName) {
    $resolvedWorkerName = $WorkerName.Trim()
} elseif ($hasExistingConfig -and $existingMode -eq $resolvedRuntimeMode -and $existingConfig.workerName -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.workerName)) {
    $resolvedWorkerName = ([string]$existingConfig.workerName).Trim()
} else {
    $modeTag = if ($resolvedRuntimeMode -eq "wsl2") { "WSL2" } else { "Native" }
    $resolvedWorkerName = "Windows $modeTag Worker ($env:COMPUTERNAME/$SafeInstance)"
}

$resolvedProjectID = if ($hasExistingConfig -and $existingConfig.projectID -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.projectID)) {
    ([string]$existingConfig.projectID).Trim()
} else { "win-trial-project" }

$resolvedModel = if ($hasExistingConfig -and $existingConfig.model -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.model)) {
    ([string]$existingConfig.model).Trim()
} else { "gpt-6.1-sol" }

# Resolve CaCertPath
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
    if ($resolvedRuntimeMode -eq "wsl2") {
        $wslCaCertPath = Convert-ToWslPath $resolvedCaCertPath
    }
}

# Resolve Relay / Control URLs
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

# Resolve mobileDownloads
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

# Resolve WSL paths only if in WSL2 mode
$wslOpsSh = ""
$wslBase = ""
$wslRuntimeDir = ""
$wslStateDir = ""
if ($resolvedRuntimeMode -eq "wsl2") {
    $wslOpsSh = Convert-ToWslPath (Join-Path $PackageRoot "scripts\wsl-ops.sh")
    $wslHome = (& wsl.exe -d $resolvedWslDistro --exec /bin/bash $wslOpsSh home).Trim()
    if (-not $wslHome -or -not $wslHome.StartsWith('/')) {
        throw "Failed to resolve Linux HOME inside WSL2 distro '$resolvedWslDistro'."
    }
    $wslBase = "$wslHome/.local/share/happy-win-client/$SafeInstance"
    $wslRuntimeDir = "$wslBase/runtime"
    $wslStateDir = "$wslBase/state"
}

# Stop any running processes of the same target install directory cleanly before mutating files
$wasWorkerRunning = $false
$installDirExists = Test-Path -LiteralPath $InstallDir -PathType Container
if ($installDirExists) {
    $procInfo = Inspect-TargetInstallProcesses $InstallDir
    if ($procInfo.ActiveTaskProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_ACTIVE_TASK]")
        [Console]::Error.WriteLine("Refusing to overwrite '$InstallDir' while active detached coding task(s) are running from this directory:")
        foreach ($tp in $procInfo.ActiveTaskProcesses) {
            [Console]::Error.WriteLine("  PID=$($tp.ProcessId) Name=$($tp.Name) Exe=$($tp.ExecutablePath)")
        }
        exit 3
    }
    if ($procInfo.OtherDirProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_PROCESS_IN_USE]")
        [Console]::Error.WriteLine("Refusing to overwrite '$InstallDir' because unrelated process(es) are running from this directory:")
        foreach ($op in $procInfo.OtherDirProcesses) {
            [Console]::Error.WriteLine("  PID=$($op.ProcessId) Name=$($op.Name) Exe=$($op.ExecutablePath)")
        }
        exit 3
    }

    # 1. Gracefully close HappyDesktop.exe for this instance if running (never kills background tasks)
    if ($procInfo.DesktopProcesses.Count -gt 0) {
        $desktopStopped = Stop-HappyInstanceDesktopGracefully $InstallDir 8
        if (-not $desktopStopped) {
            foreach ($dp in @((Inspect-TargetInstallProcesses $InstallDir).DesktopProcesses)) {
                try { Stop-Process -Id $dp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
            }
            Start-Sleep -Milliseconds 400
        }
        Write-Host "  - Closed existing Happy Desktop window for '$SafeInstance'"
    }

    # 2. Stop Launcher first so it cannot auto-respawn Worker while upgrading
    if ($procInfo.LauncherProcesses.Count -gt 0) {
        foreach ($lp in $procInfo.LauncherProcesses) {
            try { Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
        $waitDeadline = (Get-Date).AddSeconds(8)
        while ((Get-Date) -lt $waitDeadline) {
            $rem = @((Inspect-TargetInstallProcesses $InstallDir).LauncherProcesses)
            if ($rem.Count -eq 0) { break }
            Start-Sleep -Milliseconds 200
        }
        Remove-Item -Force (Join-Path $InstallDir "launcher.pid") -ErrorAction SilentlyContinue
        Write-Host "  - Stopped existing Happy Web Launcher for '$SafeInstance'"
    }

    # 3. Stop existing worker + instance-owned Hosted Dots cleanly
    if ($existingMode -eq "wsl2" -and $existingConfig.wslDistro -and $existingConfig.wslStateDir) {
        $prevWslOps = Convert-ToWslPath (Join-Path $PackageRoot "scripts\wsl-ops.sh")
        $prevWStatus = (& wsl.exe -d ([string]$existingConfig.wslDistro) --exec /bin/bash $prevWslOps worker-status ([string]$existingConfig.wslStateDir) 2>$null | Out-String).Trim()
        if ($prevWStatus -like "RUNNING:*") {
            $wasWorkerRunning = ($existingMode -eq $resolvedRuntimeMode)
            & wsl.exe -d ([string]$existingConfig.wslDistro) --exec /bin/bash $prevWslOps stop-worker ([string]$existingConfig.wslStateDir) 2>&1 | Out-Null
            Write-Host "  - Stopped existing WSL2 Worker for '$SafeInstance'"
        }
    } elseif ($procInfo.WorkerProcesses.Count -gt 0 -or $procInfo.HostedDotProcesses.Count -gt 0 -or (Test-Path (Join-Path $InstallDir "state\worker.pid"))) {
        $existingNode = Join-Path $InstallDir "runtime-win\node.exe"
        $existingBoot = Join-Path $InstallDir "worker-win\worker-bootstrap.mjs"
        if ($procInfo.WorkerProcesses.Count -gt 0 -and $existingMode -eq $resolvedRuntimeMode) {
            $wasWorkerRunning = $true
        }
        if ((Test-Path $existingNode) -and (Test-Path $existingBoot) -and (Test-Path $configPath)) {
            $stRes = Run-NodeWithOptionalCa $existingNode @($existingBoot, "worker-status", "--config", $configPath) ""
            if ($stRes.Output -like "RUNNING:*") {
                $wasWorkerRunning = ($existingMode -eq $resolvedRuntimeMode)
            }
            Run-NodeWithOptionalCa $existingNode @($existingBoot, "stop-worker", "--config", $configPath) "" | Out-Null
            Write-Host "  - Stopped existing Native Windows Worker for '$SafeInstance'"
        }

        # Wait up to 8s for graceful Hosted Dot & Worker exit, then clean up ONLY verified
        # instance-owned Worker PIDs (without /T) and verified Hosted Dot producer trees
        # (handles upgrading from older packages whose stop-worker left Hosted Dot processes alive).
        $stopDeadline = (Get-Date).AddSeconds(8)
        while ((Get-Date) -lt $stopDeadline) {
            $post = Inspect-TargetInstallProcesses $InstallDir
            if ($post.WorkerProcesses.Count -eq 0 -and $post.HostedDotProcesses.Count -eq 0) { break }
            Start-Sleep -Milliseconds 300
        }
        $post = Inspect-TargetInstallProcesses $InstallDir
        foreach ($wp in $post.WorkerProcesses) {
            try { & taskkill.exe /PID $wp.ProcessId /F 2>&1 | Out-Null } catch {}
        }
        foreach ($hd in $post.HostedDotRoots) {
            try { & taskkill.exe /PID $hd.ProcessId /T /F 2>&1 | Out-Null } catch {}
        }
        Start-Sleep -Milliseconds 400
        $postAfterRoots = Inspect-TargetInstallProcesses $InstallDir
        foreach ($hp in $postAfterRoots.HostedDotProcesses) {
            try { Stop-Process -Id $hp.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
        $cleanupDeadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $cleanupDeadline) {
            $rem = Inspect-TargetInstallProcesses $InstallDir
            if ($rem.WorkerProcesses.Count -eq 0 -and $rem.HostedDotProcesses.Count -eq 0) { break }
            Start-Sleep -Milliseconds 250
        }
    }

    $afterStop = Inspect-TargetInstallProcesses $InstallDir
    if ($afterStop.ActiveTaskProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_ACTIVE_TASK]")
        foreach ($tp in $afterStop.ActiveTaskProcesses) {
            [Console]::Error.WriteLine("  ACTIVE_TASK PID=$($tp.ProcessId) Name=$($tp.Name) Exe=$($tp.ExecutablePath)")
        }
        exit 3
    }
    if ($afterStop.OtherDirProcesses.Count -gt 0 -or $afterStop.WorkerProcesses.Count -gt 0 -or $afterStop.HostedDotProcesses.Count -gt 0 -or $afterStop.LauncherProcesses.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_PROCESS_IN_USE]")
        foreach ($p in @($afterStop.LauncherProcesses + $afterStop.WorkerProcesses + $afterStop.HostedDotProcesses + $afterStop.OtherDirProcesses)) {
            [Console]::Error.WriteLine("  STILL_RUNNING PID=$($p.ProcessId) Name=$($p.Name) Exe=$($p.ExecutablePath)")
        }
        exit 3
    }

    $lockedFiles = @()
    $lockDeadline = (Get-Date).AddSeconds(3)
    do {
        $lockedFiles = @(Get-LockedInstallFiles $InstallDir)
        if ($lockedFiles.Count -eq 0) { break }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $lockDeadline)

    if ($lockedFiles.Count -gt 0) {
        [Console]::Error.WriteLine("[INSTALL_BLOCKED_FILE_LOCKED]")
        foreach ($lf in $lockedFiles) { [Console]::Error.WriteLine("  LOCKED: $lf") }
        exit 3
    }
}

# Pick free loopback port
$chosenPort = $preferredPort
if (-not (Test-LoopbackPortAvailable $preferredPort)) {
    if ($explicitPort) {
        throw "Requested loopback port $preferredPort is already in use by another process."
    }
    $chosenPort = Find-FreeLoopbackPort ($preferredPort + 1)
    Write-Host "  - Port $preferredPort is busy; auto-selected free loopback port: $chosenPort"
} else {
    Write-Host "  - Local loopback port: $chosenPort"
}

Write-Host "[2/6] Installing Happy Client files to $InstallDir..."
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
New-Item -ItemType Directory -Path $ProjectDir -Force | Out-Null

$foldersToCopy = @("launcher", "scripts", "runtime-win")
$winWorkerTar = Join-Path $PackageRoot "worker-runtime-win-x64.tar.gz"
$useWinWorkerTar = ($resolvedRuntimeMode -eq "windows") -and (Test-Path -LiteralPath $winWorkerTar -PathType Leaf)
if ($resolvedRuntimeMode -eq "windows" -and -not $useWinWorkerTar) {
    $foldersToCopy += "worker-win"
}
foreach ($folder in $foldersToCopy) {
    $src = Join-Path $PackageRoot $folder
    if (-not (Test-Path $src)) { continue }
    $dst = Join-Path $InstallDir $folder
    Copy-TreeSafe $src $dst
}
# Remove legacy duplicate bundled web/ folder on upgrade (UI is now served by formal Happy Web).
$legacyWebDir = Join-Path $InstallDir "web"
if (Test-Path -LiteralPath $legacyWebDir) {
    Remove-Item -Recurse -Force $legacyWebDir -ErrorAction SilentlyContinue
}
foreach ($file in @("HappyDesktop.exe", "VERSION", "README-WINDOWS.md", "defaults.json")) {
    $src = Join-Path $PackageRoot $file
    if (Test-Path $src) { Copy-Item -Force $src (Join-Path $InstallDir $file) }
}

$winRuntimeDir = Join-Path $InstallDir "runtime-win"
$winWorkerDir  = Join-Path $InstallDir "worker-win"
$winStateDir   = Join-Path $InstallDir "state"

if ($resolvedRuntimeMode -eq "windows") {
    if ($useWinWorkerTar) {
        Write-Host "[3/6] Extracting zero-symlink Native Windows Worker runtime & hardening NTFS ACL..."
        if (Test-Path $winWorkerDir) { Remove-Item -Recurse -Force $winWorkerDir -ErrorAction SilentlyContinue }
        New-Item -ItemType Directory -Path $winWorkerDir -Force | Out-Null
        $tarOut = & tar.exe -xzf $winWorkerTar -C $winWorkerDir 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to extract worker-runtime-win-x64.tar.gz to '$winWorkerDir': $tarOut"
        }
    } else {
        Write-Host "[3/6] Hardening private Windows Worker state directory with NTFS ACL (current user SID only)..."
    }
    $ownerSid = Harden-WindowsPrivateDirAcl $winStateDir
    Write-Host "  - Protected state dir: $winStateDir (owner SID=$ownerSid)"
} else {
    Write-Host "[3/6] Unpacking SHA-256 verified optional Linux x64 Worker runtime into WSL2 ext4 ($wslRuntimeDir)..."
    if (-not $verifiedWslRuntimeArchive -or -not (Test-Path -LiteralPath $verifiedWslRuntimeArchive -PathType Leaf)) {
        throw "Verified WSL2 runtime component archive is missing: $verifiedWslRuntimeArchive"
    }
    try {
        $runtimeArchiveWsl = Convert-ToWslPath $verifiedWslRuntimeArchive
        & wsl.exe -d $resolvedWslDistro --exec /bin/bash $wslOpsSh unpack $wslBase $wslStateDir $wslRuntimeDir $runtimeArchiveWsl
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to unpack Worker runtime inside WSL2 ($resolvedWslDistro)."
        }
    } finally {
        if ($cleanupTempWslArchive -and $verifiedWslRuntimeArchive) {
            Remove-Item -Force $verifiedWslRuntimeArchive -ErrorAction SilentlyContinue
        }
    }
}

Write-Host "[4/6] Writing local configuration (no credentials stored in package)..."
$exportReg = if ($resolvedRuntimeMode -eq "wsl2") { Convert-ToWslPath (Join-Path $InstallDir "worker-registration.json") } else { Join-Path $InstallDir "worker-registration.json" }
$exportSt  = if ($resolvedRuntimeMode -eq "wsl2") { Convert-ToWslPath (Join-Path $InstallDir "worker-status.json") } else { Join-Path $InstallDir "worker-status.json" }
$exportEnr = if ($resolvedRuntimeMode -eq "wsl2") { Convert-ToWslPath (Join-Path $InstallDir "worker-enrollment.json") } else { Join-Path $InstallDir "worker-enrollment.json" }

$resolvedFormalWebUrl = ""
if ($explicitFormalWebUrl) {
    $resolvedFormalWebUrl = $FormalWebUrl.Trim()
} elseif ($hasExistingConfig -and $existingConfig.formalWebUrl -and -not [string]::IsNullOrWhiteSpace([string]$existingConfig.formalWebUrl)) {
    $resolvedFormalWebUrl = ([string]$existingConfig.formalWebUrl).Trim()
} elseif ($pkgDefaults -and $pkgDefaults.defaultFormalWebUrl -and -not [string]::IsNullOrWhiteSpace([string]$pkgDefaults.defaultFormalWebUrl)) {
    $resolvedFormalWebUrl = ([string]$pkgDefaults.defaultFormalWebUrl).Trim()
} elseif ($cleanOrigin) {
    $resolvedFormalWebUrl = "$cleanOrigin/happy/"
}
if ($resolvedFormalWebUrl) {
    try {
        $fwUri = [System.Uri]$resolvedFormalWebUrl
        if (($fwUri.Scheme -ne "https" -and $fwUri.Scheme -ne "http") -or $fwUri.UserInfo -or $fwUri.Query -or $fwUri.Fragment) {
            throw "FormalWebUrl must be a clean http(s) URL without credentials, query, or hash."
        }
        if (-not $resolvedFormalWebUrl.EndsWith("/")) { $resolvedFormalWebUrl = "$resolvedFormalWebUrl/" }
    } catch {
        throw "Invalid FormalWebUrl '$resolvedFormalWebUrl': $($_.Exception.Message)"
    }
}
$resolvedSetupCompleted = $false
if ($hasExistingConfig -and $null -ne $existingConfig.setupCompleted) {
    $resolvedSetupCompleted = [bool]$existingConfig.setupCompleted
}

$configObj = [ordered]@{
    version                = 2
    runtimeMode            = $resolvedRuntimeMode
    instanceName           = $SafeInstance
    port                   = $chosenPort
    remoteOrigin           = $cleanOrigin
    formalWebUrl           = $resolvedFormalWebUrl
    relayPath              = $resolvedRelayPath
    controlPath            = $resolvedControlPath
    proxyMode              = "local-proxy"
    caCertPath             = $resolvedCaCertPath
    windowsRuntimeDir      = $winRuntimeDir
    windowsWorkerDir       = if ($resolvedRuntimeMode -eq "windows") { $winWorkerDir } else { "" }
    windowsStateDir        = if ($resolvedRuntimeMode -eq "windows") { $winStateDir } else { "" }
    wslCaCertPath          = $wslCaCertPath
    wslDistro              = $resolvedWslDistro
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
    setupCompleted         = $resolvedSetupCompleted
    mobileDownloads        = [ordered]@{
        androidStoreUrl  = $resolvedAndroidStoreUrl
        androidApkUrl    = $resolvedAndroidApkUrl
        iosStoreUrl      = $resolvedIosStoreUrl
        iosTestFlightUrl = $resolvedIosTestFlightUrl
    }
    exportRegistrationPath = $exportReg
    exportStatusPath       = $exportSt
    exportEnrollmentPath   = $exportEnr
    model                  = $resolvedModel
}
Write-Utf8NoBomAtomic $configPath ($configObj | ConvertTo-Json -Depth 6)

if ($resolvedRuntimeMode -eq "windows") {
    Write-Host "[5/6] Initializing isolated Worker Ed25519 identity in native Windows private state..."
    $installedNode = Join-Path $winRuntimeDir "node.exe"
    $installedBoot = Join-Path $winWorkerDir "worker-bootstrap.mjs"
    $initRes = Run-NodeWithOptionalCa $installedNode @($installedBoot, "init", "--config", $configPath) $resolvedCaCertPath
    if ($initRes.ExitCode -ne 0) {
        throw "Native Windows Worker identity init failed: $($initRes.Output)"
    }
    Write-Host "  $($initRes.Output)"
    # Normalize child file owners created under an elevated Admin token back to the current user SID
    Harden-WindowsPrivateDirAcl $winStateDir | Out-Null
} else {
    Write-Host "[5/6] Initializing isolated Worker Ed25519 identity inside WSL2 ext4..."
    $wslConfigPath = Convert-ToWslPath $configPath
    if ($wslCaCertPath) {
        $initOut = & wsl.exe -d $resolvedWslDistro -- env "NODE_EXTRA_CA_CERTS=$wslCaCertPath" "$wslRuntimeDir/node/bin/node" "$wslRuntimeDir/worker-bootstrap.mjs" init --config "$wslConfigPath" 2>&1
    } else {
        $initOut = & wsl.exe -d $resolvedWslDistro -- "$wslRuntimeDir/node/bin/node" "$wslRuntimeDir/worker-bootstrap.mjs" init --config "$wslConfigPath" 2>&1
    }
    if ($LASTEXITCODE -ne 0) {
        throw "WSL2 Worker identity init failed: $initOut"
    }
    Write-Host "  $initOut"
}

Write-Host "[6/6] Creating Windows launch, CLI, and management entrypoints..."
$cmdErrorTail = "set `"EXIT_CODE=%ERRORLEVEL%`"`r`nif not `"%EXIT_CODE%`"==`"0`" (`r`n  echo.`r`n  echo [ERROR] Command failed with exit code %EXIT_CODE%.`r`n  if `"%HAPPY_NON_INTERACTIVE%`"==`"`" pause`r`n)`r`nexit /b %EXIT_CODE%`r`n"
$startCmd      = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\start.ps1`" -InstallDir `"%~dp0.`" %*`r`n$cmdErrorTail"
$stopCmd       = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\stop.ps1`" -InstallDir `"%~dp0.`" %*`r`n$cmdErrorTail"
$restartCmd    = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\restart.ps1`" -InstallDir `"%~dp0.`" %*`r`n$cmdErrorTail"
$statusCmd     = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\status.ps1`" -InstallDir `"%~dp0.`" %*`r`nset `"EXIT_CODE=%ERRORLEVEL%`"`r`nif `"%HAPPY_NON_INTERACTIVE%`"==`"`" pause`r`nexit /b %EXIT_CODE%`r`n"
$openWebCmd    = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\start.ps1`" -InstallDir `"%~dp0.`" -OpenBrowser %*`r`n$cmdErrorTail"
$openConsoleCmd = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\start.ps1`" -InstallDir `"%~dp0.`" -OpenConsole -LauncherOnly %*`r`n$cmdErrorTail"
$repairCmd     = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\repair.ps1`" -InstallDir `"%~dp0.`" %*`r`nset `"EXIT_CODE=%ERRORLEVEL%`"`r`nif `"%HAPPY_NON_INTERACTIVE%`"==`"`" pause`r`nexit /b %EXIT_CODE%`r`n"
$uninstallCmd  = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0scripts\uninstall.ps1`" -InstallDir `"%~dp0.`" %*`r`n$cmdErrorTail"

if ($resolvedRuntimeMode -eq "windows") {
    $happyCliCmd = "@echo off`r`nsetlocal`r`nif `"%HAPPY_HOME_DIR%`"==""`" set `"HAPPY_HOME_DIR=%~dp0state\happy`"`r`nset `"PATH=%~dp0runtime-win;%~dp0runtime-win\codex\bin;%~dp0runtime-win\codex\codex-path;%PATH%`"`r`n`"%~dp0runtime-win\node.exe`" `"%~dp0worker-win\packages\happy-cli\bin\happy.mjs`" %*`r`nexit /b %ERRORLEVEL%`r`n"
} else {
    $happyCliCmd = "@echo off`r`nsetlocal`r`nwsl.exe -d `"$resolvedWslDistro`" -- env `"HAPPY_HOME_DIR=$wslStateDir/happy`" `"$wslRuntimeDir/node/bin/node`" `"$wslRuntimeDir/packages/happy-cli/bin/happy.mjs`" %*`r`nexit /b %ERRORLEVEL%`r`n"
}

Write-Utf8NoBomAtomic (Join-Path $InstallDir "Start-Happy.cmd") $startCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Stop-Happy.cmd") $stopCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Restart-Happy.cmd") $restartCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Status-Happy.cmd") $statusCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Open-Happy-Web.cmd") $openWebCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Open-Happy-Console.cmd") $openConsoleCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Repair-Happy.cmd") $repairCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "Uninstall-Happy.cmd") $uninstallCmd
Write-Utf8NoBomAtomic (Join-Path $InstallDir "happy.cmd") $happyCliCmd

$installedDesktopExe = Join-Path $InstallDir "HappyDesktop.exe"
$hasDesktopExe = Test-Path -LiteralPath $installedDesktopExe -PathType Leaf
if (-not $NoDesktopShortcut) {
    try {
        $desktop = [Environment]::GetFolderPath("Desktop")
        if ($desktop -and (Test-Path $desktop)) {
            $shell = New-Object -ComObject WScript.Shell
            $lnk = $shell.CreateShortcut((Join-Path $desktop "Happy Client ($SafeInstance).lnk"))
            if ($hasDesktopExe) {
                $lnk.TargetPath = $installedDesktopExe
                $lnk.Arguments = "--install-dir `"$InstallDir`""
                $lnk.IconLocation = "$installedDesktopExe,0"
                $lnk.Description = "Open Happy Desktop ($SafeInstance)"
            } else {
                $lnk.TargetPath = Join-Path $InstallDir "Open-Happy-Web.cmd"
                $lnk.Description = "Open Happy Web Client ($SafeInstance)"
            }
            $lnk.WorkingDirectory = $InstallDir
            $lnk.Save()
            $consoleLink = $shell.CreateShortcut((Join-Path $desktop "Happy 本机配置 ($SafeInstance).lnk"))
            $consoleLink.TargetPath = Join-Path $InstallDir "Open-Happy-Console.cmd"
            $consoleLink.WorkingDirectory = $InstallDir
            $consoleLink.Save()
        }
    } catch {
        Write-Warning "Desktop shortcut skipped: $($_.Exception.Message)"
    }
}

if (-not $SkipStart) {
    if ($wasWorkerRunning) {
        & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:(-not $NoOpenBrowser) -StartWorker
    } else {
        & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir -OpenBrowser:(-not $NoOpenBrowser) -NoAutoWorker
    }
}

Write-Host ""
Write-Host "Installation complete!"
Write-Host "  RuntimeMode : $resolvedRuntimeMode"
Write-Host "  InstallDir  : $InstallDir"
Write-Host "  Port        : $chosenPort"
Write-Host "  Entry URL   : http://127.0.0.1:$chosenPort/"
Write-Host "  Formal Web  : $(if ($resolvedFormalWebUrl) { $resolvedFormalWebUrl } else { '<unconfigured>' })"
Write-Host "  Setup URL   : http://127.0.0.1:$chosenPort/setup"
Write-Host "  Console URL : http://127.0.0.1:$chosenPort/client-setup"
Write-Host "  Relay URL   : $(if ($cleanRelayUrl) { $cleanRelayUrl } else { '<unconfigured>' })"
if ($hasDesktopExe) {
    Write-Host "  Desktop App : $installedDesktopExe"
}
Write-Host "  CLI Entry   : $(Join-Path $InstallDir 'happy.cmd')"
Write-Host "  Daily Ops   : Open-Happy-Web.cmd | Open-Happy-Console.cmd | Start-Happy.cmd | Stop-Happy.cmd | Restart-Happy.cmd | Status-Happy.cmd | Repair-Happy.cmd"
if ($resolvedRuntimeMode -eq "windows") {
    Write-Host "  ProjectDir  : $ProjectDir (Native Windows)"
    Write-Host "  StateDir    : $winStateDir (NTFS ACL protected)"
} else {
    Write-Host "  ProjectDir  : $ProjectDir  <->  $wslProjectDir"
    Write-Host "  WSL State   : $wslStateDir (ext4, 0700)"
}
Write-Host "  Registration: $(Join-Path $InstallDir 'worker-registration.json')"
