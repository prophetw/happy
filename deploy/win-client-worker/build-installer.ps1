param([Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][int]$BuildNumber)
$ErrorActionPreference = 'Stop'
$compiler = @("$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
    (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Inno Setup 6\ISCC.exe')) |
    Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (!$compiler) { throw 'Install Inno Setup 6.7 or later (current user) before packaging.' }
& $compiler /Qp "/DVersion=$Version" "/DBuildNumber=$BuildNumber" "$PSScriptRoot\Happy.iss"
if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed: $LASTEXITCODE" }
