param(
    [string]$InstallDir = "",
    [switch]$VerifyOnly,
    [switch]$Json,
    [switch]$StartAfterRepair
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) { $InstallDir = Split-Path -Parent $PSScriptRoot }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$configPath = Join-Path $InstallDir "config.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "Missing config.json in $InstallDir"
}

. (Join-Path $PSScriptRoot "acl-helpers.ps1")

$cfg = Get-Content -Raw -Encoding UTF8 $configPath | ConvertFrom-Json
$runtimeMode = "windows"
if ($cfg.runtimeMode -eq "wsl2") {
    $runtimeMode = "wsl2"
} elseif (-not $cfg.runtimeMode -and $cfg.wslDistro -and $cfg.wslRuntimeDir) {
    $runtimeMode = "wsl2"
}

if ($runtimeMode -ne "windows") {
    $res = [PSCustomObject]@{
        ok          = $true
        runtimeMode = $runtimeMode
        code        = "WSL2_NO_WINDOWS_STATE_ACL"
        message     = "Instance uses WSL2 mode; private state is protected by Linux 0700/0600 permissions inside WSL2."
    }
    if ($Json) { $res | ConvertTo-Json -Depth 6 } else { Write-Host $res.message }
    exit 0
}

$winStateDir = if ($cfg.windowsStateDir) { [string]$cfg.windowsStateDir } else { Join-Path $InstallDir "state" }
$aclResult = Repair-WindowsPrivateStateAcl -DirPath $winStateDir -VerifyOnly:$VerifyOnly -CreateIfMissing:(-not $VerifyOnly)

$identityPath = Join-Path $winStateDir "credentials\identity.json"
$ownerPath = Join-Path $winStateDir "owner.json"
$accessKeyPath = Join-Path $winStateDir "happy\access.key"
$machineId = ""
$userId = ""
$paired = $false

if (Test-Path -LiteralPath $identityPath -PathType Leaf) {
    try {
        $idObj = Get-Content -Raw -Encoding UTF8 $identityPath | ConvertFrom-Json
        if ($idObj.machineID) { $machineId = [string]$idObj.machineID }
    } catch {}
}
if ((Test-Path -LiteralPath $ownerPath -PathType Leaf) -and (Test-Path -LiteralPath $accessKeyPath -PathType Leaf)) {
    try {
        $ownerObj = Get-Content -Raw -Encoding UTF8 $ownerPath | ConvertFrom-Json
        if ($ownerObj.userID) {
            $userId = [string]$ownerObj.userID
            $paired = $true
        }
    } catch {}
}

$summary = [PSCustomObject]@{
    ok          = $aclResult.ok
    runtimeMode = "windows"
    installDir  = $InstallDir
    stateDir    = $winStateDir
    verifyOnly  = [bool]$VerifyOnly
    acl         = $aclResult
    preserved   = [PSCustomObject]@{
        hasIdentity = [bool]($machineId -ne "")
        machineID   = $machineId
        paired      = $paired
        userID      = $userId
    }
}

if ($Json) {
    $summary | ConvertTo-Json -Depth 6
} else {
    Write-Host "=== Happy Windows In-Place State & ACL Repair ==="
    Write-Host "InstallDir     : $InstallDir"
    Write-Host "StateDir       : $winStateDir"
    Write-Host "Owner SID      : $($aclResult.ownerSid)"
    Write-Host "ACL Result     : $($aclResult.code) (ok=$($aclResult.ok))"
    Write-Host "Checked        : $($aclResult.directoriesChecked) dir(s), $($aclResult.filesChecked) file(s)"
    Write-Host "Repaired       : $($aclResult.repairedDirs) dir(s), $($aclResult.repairedFiles) file(s)"
    if ($aclResult.skippedReparsePoints.Count -gt 0) {
        Write-Warning "Skipped reparse points (links not followed): $($aclResult.skippedReparsePoints -join ', ')"
    }
    if ($aclResult.foreignOwnerPaths.Count -gt 0) {
        Write-Warning "Refused to modify foreign-owner paths: $($aclResult.foreignOwnerPaths -join ', ')"
    }
    if ($aclResult.unreadableFiles.Count -gt 0) {
        Write-Warning "Still unreadable files: $($aclResult.unreadableFiles -join ', ')"
    }
    Write-Host "Preserved ID   : machineID=$(if ($machineId) { $machineId } else { '<not initialized>' }), paired=$paired"
}

if (-not $aclResult.ok) {
    exit 1
}

if ($StartAfterRepair -and -not $VerifyOnly) {
    & (Join-Path $InstallDir "scripts\start.ps1") -InstallDir $InstallDir
}
