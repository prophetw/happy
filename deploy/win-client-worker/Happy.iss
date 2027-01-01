[Setup]
AppId=HappyDesktop
AppName=Happy
AppVersion={#Version}
AppVerName=Happy · 构建 {#BuildNumber}
VersionInfoVersion=0.5.0.0
DefaultDirName={localappdata}\HappyClientWorker\default
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=no
DisableWelcomePage=yes
DisableFinishedPage=yes
DirExistsWarning=no
UsePreviousAppDir=no
SetupMutex=HappyDesktopNativeSetup
CloseApplications=no
RestartApplications=no
; All uninstall paths use the same per-instance, manifest-aware remover in HKCU.
Uninstallable=no
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
OutputDir=out
OutputBaseFilename=HappySetup-{#Version}-x64
ShowLanguageDialog=no

[Messages]
SetupWindowTitle=Happy 安装程序
WizardReady=安装 Happy
ReadyLabel1=构建 {#BuildNumber}    ·    Windows x64
ReadyLabel2b=仅为当前用户安装，无需管理员权限。%n%n升级将保留账号、工作目录和会话。安装完成后会自动启动 Happy。
ReadyMemoDir=安装位置
ButtonInstall=安装(&I)
ButtonCancel=取消
WizardInstalling=正在安装 Happy
InstallingLabel=正在准备本机服务，请稍候。
StatusExtractFiles=正在解压安装文件…

[Files]
Source: "payload\*"; Excludes: "SHA256SUMS"; DestDir: "{tmp}\Happy"; Flags: ignoreversion recursesubdirs createallsubdirs deleteafterinstall
Source: "payload\SHA256SUMS"; DestDir: "{tmp}\Happy"; Flags: ignoreversion deleteafterinstall; AfterInstall: InstallHappy

[Code]
var
  InstallSucceeded: Boolean;

function CanLaunch: Boolean;
begin
  Result := InstallSucceeded;
end;

function GetCustomSetupExitCode: Integer;
begin
  if InstallSucceeded then Result := 0 else Result := 1;
end;

procedure InstallHappy;
var
  Code: Integer;
  Params: String;
  Failure: String;
begin
  WizardForm.StatusLabel.Caption := '正在校验文件并安装本机服务…';
  Params := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' +
    ExpandConstant('{tmp}\Happy\scripts\install.ps1') + '" -InstallDir "' +
    ExpandConstant('{app}') + '" -NativeSetup -NonInteractive -SkipStart';
  InstallSucceeded := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    Params, ExpandConstant('{tmp}\Happy'), SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0);
  Log(Format('Happy install.ps1 result: %d', [Code]));
  if not InstallSucceeded then
  begin
    if Code = 3 then
      Failure := '本机仍有任务或文件正在使用，请稍后再试。'
    else
      Failure := '安装未完成，请检查已安装版本、可用空间、文件完整性和目录权限。';
    SuppressibleMsgBox(Failure, mbError, MB_OK, IDOK);
  end;
end;

[Run]
Filename: "{app}\HappyDesktop.exe"; Parameters: "--install-dir ""{app}"""; WorkingDir: "{app}"; Flags: nowait; Check: CanLaunch
