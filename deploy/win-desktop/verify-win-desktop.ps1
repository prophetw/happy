<#
.SYNOPSIS
  Isolated native Windows functional, security, and resource verification harness for HappyDesktop.exe.
  Creates temporary QA instance directories on isolated loopback ports, never touches real accounts,
  real HappyClientWorker installs, or real user autostart entries, and cleans up temporary registry keys.
#>
param(
    [string]$DesktopExe = "",
    [string]$ArtifactsDir = "",
    [int]$QaPort = 28765,
    [switch]$KeepTemp
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $scriptDir "..\.."))

if (-not $DesktopExe) {
    $DesktopExe = Join-Path $repoRoot ".e2e-artifacts\win-desktop\HappyDesktop.exe"
}
$DesktopExe = [System.IO.Path]::GetFullPath($DesktopExe)
if (-not (Test-Path -LiteralPath $DesktopExe -PathType Leaf)) {
    throw "HappyDesktop.exe not found at $DesktopExe. Run build-win-desktop.ps1 first."
}

$runId = "qa-" + (Get-Date -Format "yyyyMMdd-HHmmss")
if (-not $ArtifactsDir) {
    $ArtifactsDir = Join-Path $repoRoot ".e2e-artifacts\win-desktop-verify-$runId"
}
$ArtifactsDir = [System.IO.Path]::GetFullPath($ArtifactsDir)
New-Item -ItemType Directory -Path $ArtifactsDir -Force | Out-Null

$qaBase = if (Test-Path "D:\") { "D:\happy-desktop-qa-tmp" } else { $env:TEMP }
$tempRoot = Join-Path $qaBase ("happy-desktop-qa-" + $runId)
$qaOnlineDir = Join-Path $tempRoot "inst-online"
$qaOfflineDir = Join-Path $tempRoot "inst-offline"
$qaWorkDir1 = Join-Path $tempRoot "workspace-one"
$qaWorkDir2 = Join-Path $tempRoot "workspace-two"
New-Item -ItemType Directory -Path $qaOnlineDir, $qaOfflineDir, $qaWorkDir1, $qaWorkDir2 -Force | Out-Null

$qaInstanceName = "qa_" + ($runId -replace '[^a-zA-Z0-9_-]', '_')
$qaOfflineInstanceName = "qa_off_" + ($runId -replace '[^a-zA-Z0-9_-]', '_')
$qaOffPort = $QaPort + 1
$qaDaemonPort = $QaPort + 2

# Win32 helpers for window enumeration, WM_CLOSE, visibility checks, and cropped window screenshots
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class WinDesktopTestHelper {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    public const uint WM_CLOSE = 0x0010;
    public const uint PW_RENDERFULLCONTENT = 0x00000002;

    public class WinInfo {
        public IntPtr Handle;
        public string Title;
        public bool Visible;
        public RECT Rect;
    }

    public static List<WinInfo> GetProcessWindows(uint pid) {
        var list = new List<WinInfo>();
        EnumWindows((hWnd, lParam) => {
            uint wpid;
            GetWindowThreadProcessId(hWnd, out wpid);
            if (wpid == pid) {
                var sb = new StringBuilder(512);
                GetWindowText(hWnd, sb, sb.Capacity);
                string title = sb.ToString();
                if (!string.IsNullOrEmpty(title)) {
                    RECT r;
                    GetWindowRect(hWnd, out r);
                    list.Add(new WinInfo {
                        Handle = hWnd,
                        Title = title,
                        Visible = IsWindowVisible(hWnd),
                        Rect = r
                    });
                }
            }
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

function Capture-WindowScreenshot([IntPtr]$Hwnd, [string]$OutPng) {
    $rect = New-Object WinDesktopTestHelper+RECT
    [void][WinDesktopTestHelper]::GetWindowRect($Hwnd, [ref]$rect)
    $w = [Math]::Max(1, $rect.Right - $rect.Left)
    $h = [Math]::Max(1, $rect.Bottom - $rect.Top)
    if ($w -lt 100 -or $h -lt 100) {
        return $false
    }
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $gfx.GetHdc()
    $ok = [WinDesktopTestHelper]::PrintWindow($Hwnd, $hdc, [WinDesktopTestHelper]::PW_RENDERFULLCONTENT)
    $gfx.ReleaseHdc($hdc)
    if (-not $ok) {
        # Fallback to screen copy of window rect
        $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    }
    $gfx.Dispose()
    $bmp.Save($OutPng, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    return $true
}

function Write-Utf8([string]$Path, [string]$Content) {
    $dir = Split-Path -Parent $Path
    if ($dir) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}

function Read-Utf8Safe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return "" }
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    if ($null -eq $raw) { return "" }
    return $raw
}

function Measure-InstanceResources([int]$DesktopPid, [string]$WebViewDir) {
    $procs = @()
    $dp = Get-Process -Id $DesktopPid -ErrorAction SilentlyContinue
    if ($dp) {
        $procs += [PSCustomObject]@{
            role = "desktop-shell"
            name = $dp.ProcessName
            pid = $dp.Id
            workingSetMB = [math]::Round($dp.WorkingSet64 / 1MB, 2)
            privateMB = [math]::Round($dp.PrivateMemorySize64 / 1MB, 2)
            cpuSec = if ($null -ne $dp.CPU) { [math]::Round($dp.CPU, 2) } else { 0 }
        }
    }
    $normDir = $WebViewDir.ToLowerInvariant()
    $wvProcs = Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($normDir)
    }
    foreach ($wp in $wvProcs) {
        $gp = Get-Process -Id $wp.ProcessId -ErrorAction SilentlyContinue
        if ($gp) {
            $procs += [PSCustomObject]@{
                role = "webview2"
                name = $gp.ProcessName
                pid = $gp.Id
                workingSetMB = [math]::Round($gp.WorkingSet64 / 1MB, 2)
                privateMB = [math]::Round($gp.PrivateMemorySize64 / 1MB, 2)
                cpuSec = if ($null -ne $gp.CPU) { [math]::Round($gp.CPU, 2) } else { 0 }
            }
        }
    }
    $totalWs = [math]::Round((($procs | Measure-Object -Property workingSetMB -Sum).Sum), 2)
    $totalPriv = [math]::Round((($procs | Measure-Object -Property privateMB -Sum).Sum), 2)
    return [ordered]@{
        processCount = $procs.Count
        totalWorkingSetMB = $totalWs
        totalPrivateMB = $totalPriv
        processes = $procs
    }
}

$results = [ordered]@{
    runId = $runId
    desktopExe = $DesktopExe
    binarySizeMB = [math]::Round((Get-Item $DesktopExe).Length / 1MB, 2)
    tests = [ordered]@{}
    resources = [ordered]@{}
    screenshots = [ordered]@{}
}

$mockLauncherProc = $null
$desktopProcOnline = $null
$desktopProcOffline = $null

try {
    # ------------------------------------------------------------------
    # Prepare isolated QA fixture scripts & mock loopback launcher server
    # ------------------------------------------------------------------
    $qaExeOnline = Join-Path $qaOnlineDir "HappyDesktop.exe"
    $qaExeOffline = Join-Path $qaOfflineDir "HappyDesktop.exe"
    Copy-Item -LiteralPath $DesktopExe -Destination $qaExeOnline -Force
    Copy-Item -LiteralPath $DesktopExe -Destination $qaExeOffline -Force

    $markerFile = Join-Path $qaOnlineDir "qa-script-calls.log"
    Write-Utf8 $markerFile ""

    foreach ($scriptName in @("start.ps1", "stop.ps1", "restart.ps1", "repair.ps1")) {
        $body = @"
param([string]`$InstallDir = "", [switch]`$ResumePaired, [switch]`$StartWorker, [switch]`$WorkerOnly, [switch]`$Json)
Add-Content -Path (Join-Path `$InstallDir 'qa-script-calls.log') -Value ("$scriptName|ResumePaired=`$ResumePaired|StartWorker=`$StartWorker|WorkerOnly=`$WorkerOnly")
if ("$scriptName" -eq "repair.ps1" -and `$Json) {
    Write-Output '{"ok":true,"code":"QA_REPAIRED"}'
} else {
    Write-Output "QA_OK:$scriptName"
}
"@
        Write-Utf8 (Join-Path $qaOnlineDir "scripts\$scriptName") $body
        Write-Utf8 (Join-Path $qaOfflineDir "scripts\$scriptName") $body
    }

    # Online QA instance config (real formal Happy Web HTTPS + isolated loopback launcher)
    $onlineCfg = [ordered]@{
        version = 2
        runtimeMode = "windows"
        instanceName = $qaInstanceName
        port = $QaPort
        remoteOrigin = "https://szsp.suitbim.com.cn:7100"
        formalWebUrl = "https://szsp.suitbim.com.cn:7100/happy/"
        relayPath = "/home-relay"
        controlPath = "/happy-control"
        setupCompleted = $true
        windowsProjectDir = $qaWorkDir1
        windowsStateDir = (Join-Path $qaOnlineDir "state")
    } | ConvertTo-Json -Depth 4
    Write-Utf8 (Join-Path $qaOnlineDir "config.json") $onlineCfg
    Write-Utf8 (Join-Path $qaOnlineDir "VERSION") "0.5.0-win-native+3634416a67a0`nBuildNumber 100`nHappy qa-test`n"
    Write-Utf8 (Join-Path $qaOnlineDir "launcher-state.json") '{"workerDesired":"running","updatedAt":"2026-12-25T00:00:00Z","updatedBy":"qa"}'
    New-Item -ItemType Directory -Path (Join-Path $qaOnlineDir "state\happy") -Force | Out-Null

    # Offline QA instance config (unreachable formal Web + stopped launcher)
    $offlineCfg = [ordered]@{
        version = 2
        runtimeMode = "windows"
        instanceName = $qaOfflineInstanceName
        port = $qaOffPort
        remoteOrigin = "https://127.0.0.1:28999"
        formalWebUrl = "https://127.0.0.1:28999/happy/"
        relayPath = "/home-relay"
        controlPath = "/happy-control"
        setupCompleted = $true
        windowsProjectDir = $qaWorkDir1
        windowsStateDir = (Join-Path $qaOfflineDir "state")
    } | ConvertTo-Json -Depth 4
    Write-Utf8 (Join-Path $qaOfflineDir "config.json") $offlineCfg
    Write-Utf8 (Join-Path $qaOfflineDir "VERSION") "0.5.0-win-native+3634416a67a0`nHappy qa-offline`n"
    Write-Utf8 (Join-Path $qaOfflineDir "launcher-state.json") '{"workerDesired":"stopped","updatedAt":"2026-12-25T00:00:00Z","updatedBy":"stop.ps1"}'

    # Mock QA loopback launcher + security probe endpoint + mock daemon /list
    $mockServerJs = Join-Path $tempRoot "qa-mock-launcher.mjs"
    $mockCode = @'
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const port = Number(process.argv[2]);
const daemonPort = Number(process.argv[3]);
const installDir = process.argv[4];
const instanceName = process.argv[5];
const probeResultFile = path.join(installDir, 'security-probe-result.json');

let activeTasks = 0;
let workerRunning = true;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${port}`);
  if (u.pathname === '/api/local/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, instanceName, installDir, pid: process.pid, port }));
    return;
  }
  if (u.pathname === '/api/local/status') {
    const cfg = JSON.parse(fs.readFileSync(path.join(installDir, 'config.json'), 'utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      configured: true,
      config: cfg,
      worker: {
        status: {
          paired: true,
          userID: 'qa-isolated-user',
          machineID: 'qa-machine-0001',
          workerProcess: { running: workerRunning, pid: workerRunning ? process.pid : null },
          relayConnection: { checked: true, connected: workerRunning },
          aclStatus: { ok: true, unreadableFiles: [] }
        }
      },
      localHost: {
        workspaceId: 'qa-workspace-0001',
        sessionId: 'qa-session-0001',
        count: 1,
        inFlightCount: activeTasks
      },
      stateDiagnosis: {
        code: workerRunning ? 'running_online' : 'paired_stopped_explicit',
        severity: workerRunning ? 'ok' : 'warn',
        title: workerRunning ? '本机 Worker 已运行并连接到 Relay（QA 隔离桩）' : '已手动停止',
        detail: 'QA 隔离测试实例运行正常，未触碰正式账号与生产实例。'
      }
    }));
    return;
  }
  if (u.pathname === '/api/local/config' && req.method === 'POST') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const patch = JSON.parse(raw || '{}');
      const cfgPath = path.join(installDir, 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      Object.assign(cfg, patch);
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, config: cfg }));
    });
    return;
  }
  if (u.pathname === '/qa/set-active' && req.method === 'POST') {
    activeTasks = Number(u.searchParams.get('n') || '0');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, activeTasks }));
    return;
  }
  if (u.pathname === '/qa/security-probe' || u.pathname === '/qa/security-probe/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>QA Security Probe</title></head><body>
    <h2>Remote/Non-Control WebView IPC Isolation Probe</h2>
    <pre id="out">Running...</pre>
    <script>
    (async () => {
      const report = {
        hasGlobalTauri: typeof window.__TAURI__ !== 'undefined',
        customCommandBlocked: false,
        customCommandError: '',
        coreCommandBlocked: false,
        coreCommandError: ''
      };
      const inv = (window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke)
        || (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
      if (!inv) {
        report.customCommandBlocked = true;
        report.customCommandError = 'NO_TAURI_BRIDGE';
        report.coreCommandBlocked = true;
        report.coreCommandError = 'NO_TAURI_BRIDGE';
      } else {
        try {
          await inv('get_desktop_status', { liveProbe: false });
        } catch (e) {
          report.customCommandBlocked = true;
          report.customCommandError = String(e);
        }
        try {
          await inv('plugin:window|hide', { label: 'main' });
        } catch (e) {
          report.coreCommandBlocked = true;
          report.coreCommandError = String(e);
        }
      }
      document.getElementById('out').textContent = JSON.stringify(report, null, 2);
      await fetch('/qa/security-probe-report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(report)
      });
    })();
    </script></body></html>`);
    return;
  }
  if (u.pathname === '/qa/security-probe-report' && req.method === 'POST') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      fs.writeFileSync(probeResultFile, raw, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }
  if (u.pathname === '/qa/manifest-update.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      version: '0.5.0-win-native+999999999999',
      buildNumber: 101,
      desktopVersion: '0.2.0',
      notes: 'QA mock trusted update',
      zip: {
        url: `http://127.0.0.1:${port}/qa/pkg.zip`,
        bytes: 123456,
        sha256: '3441646469f80b6137631411abedc3eb7bb549c189c4fd543ab3922e51555818'
      }
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, '127.0.0.1');

const daemonServer = http.createServer((req, res) => {
  if (req.url === '/list' && req.method === 'POST') {
    const children = [];
    for (let i = 0; i < activeTasks; i++) {
      children.push({ startedBy: 'daemon', happySessionId: `qa-sess-${i+1}`, pid: process.pid });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ children }));
    return;
  }
  res.writeHead(404);
  res.end();
});
daemonServer.listen(daemonPort, '127.0.0.1');
'@
    Write-Utf8 $mockServerJs $mockCode

    $nodeExe = (Get-Command node.exe).Source
    $mockLauncherProc = Start-Process -FilePath $nodeExe `
        -ArgumentList @($mockServerJs, "$QaPort", "$qaDaemonPort", $qaOnlineDir, $qaInstanceName) `
        -WindowStyle Hidden -PassThru

    # Wait for mock launcher health
    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 200
        try {
            $h = Invoke-RestMethod -Uri "http://127.0.0.1:$QaPort/api/local/health" -TimeoutSec 2
            if ($h.ok) { $ready = $true; break }
        } catch {}
    }
    if (-not $ready) { throw "QA mock launcher failed to start on 127.0.0.1:$QaPort" }

    # ------------------------------------------------------------------
    # Test 1: Headless --print-resolved-config (redacted, zero secrets)
    # ------------------------------------------------------------------
    $cfgOut = (& $qaExeOnline --install-dir $qaOnlineDir --print-resolved-config 2>&1 | Out-String).Trim()
    $cfgJson = $cfgOut | ConvertFrom-Json
    $t1Pass = ($cfgJson.ok -eq $true) -and ($cfgJson.config.instanceName -eq $qaInstanceName) -and ($cfgJson.config.port -eq $QaPort) -and ($cfgJson.config.formalWebUrl -eq "https://szsp.suitbim.com.cn:7100/happy/")
    $results.tests.printResolvedConfig = @{
        pass = $t1Pass
        instanceName = $cfgJson.config.instanceName
        port = $cfgJson.config.port
        webviewDataDir = $cfgJson.config.webviewDataDir
    }
    if (-not $t1Pass) { throw "Test 1 failed: $cfgOut" }

    # ------------------------------------------------------------------
    # Test 2: Online launch (real formal Happy Web in WebView2), one paired-service check, Single Instance, Screenshot
    # ------------------------------------------------------------------
    $desktopProcOnline = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir) -PassThru
    function Wait-ConnectionPanel($proc) {
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 300
            $wins = [WinDesktopTestHelper]::GetProcessWindows([uint32]$proc.Id)
            if ($wins | Where-Object { $_.Visible -and $_.Title -like "*设置与诊断*" }) { return }
        }
        throw "Connection panel did not appear"
    }
    Wait-ConnectionPanel $desktopProcOnline
    $scriptCallsAfterBoot = (Read-Utf8Safe $markerFile).Trim()
    $noDuplicateStart = $scriptCallsAfterBoot -eq 'start.ps1|ResumePaired=True|StartWorker=False|WorkerOnly=False'
    $results.tests.noDuplicateWorkerStart = @{
        pass = $noDuplicateStart
        scriptCalls = $scriptCallsAfterBoot
    }

    Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir) -PassThru -Wait | Out-Null
    $mainWin = $null
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 300
        $wins = [WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOnline.Id)
        $mainWin = $wins | Where-Object { $_.Visible -and $_.Title -like "Happy (*" -and $_.Title -notlike "*设置与诊断*" } | Select-Object -First 1
        if ($mainWin) { break }
    }
    Start-Sleep -Seconds 4 # Allow formal Web page to render cleanly

    if ($mainWin) {
        $shot1 = Join-Path $ArtifactsDir "01-main-formal-web.png"
        [void][WinDesktopTestHelper]::SetForegroundWindow($mainWin.Handle)
        Start-Sleep -Milliseconds 400
        if (Capture-WindowScreenshot $mainWin.Handle $shot1) {
            $results.screenshots.mainFormalWeb = $shot1
        }
    }

    # Measure foreground resources (real WebView2 loaded with formal Happy Web)
    $results.resources.foregroundOnline = Measure-InstanceResources $desktopProcOnline.Id (Join-Path $qaOnlineDir "desktop-webview")

    # Single-instance check: launch 2nd copy -> must exit 0 quickly and NOT spawn a second long-lived process
    $dupStart = Get-Date
    $dupProc = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir) -PassThru -Wait
    $dupMs = [math]::Round(((Get-Date) - $dupStart).TotalMilliseconds)
    $aliveCount = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Id -eq $desktopProcOnline.Id }).Count
    $results.tests.singleInstance = @{
        pass = ($dupProc.ExitCode -eq 0) -and ($dupMs -lt 5000) -and ($aliveCount -eq 1)
        secondExitCode = $dupProc.ExitCode
        secondDurationMs = $dupMs
    }

    # ------------------------------------------------------------------
    # Test 3: Open Trusted Local Control Panel (--open-control handoff) & Screenshot
    # ------------------------------------------------------------------
    $ctrlTrigger = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--open-control") -PassThru -Wait
    $ctrlWin = $null
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        $wins = [WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOnline.Id)
        $ctrlWin = $wins | Where-Object { $_.Visible -and $_.Title -like "*设置与诊断*" } | Select-Object -First 1
        if ($ctrlWin) { break }
    }
    Start-Sleep -Seconds 2
    if ($ctrlWin) {
        $shot2 = Join-Path $ArtifactsDir "02-control-panel-online.png"
        [void][WinDesktopTestHelper]::SetForegroundWindow($ctrlWin.Handle)
        Start-Sleep -Milliseconds 400
        if (Capture-WindowScreenshot $ctrlWin.Handle $shot2) {
            $results.screenshots.controlPanelOnline = $shot2
        }
    }
    $results.tests.controlPanelWindow = @{
        pass = ($null -ne $ctrlWin) -and ($ctrlTrigger.ExitCode -eq 0)
        title = if ($ctrlWin) { $ctrlWin.Title } else { "" }
    }

    # ------------------------------------------------------------------
    # Test 4: Close Window -> Hide to Tray (process + service survive!) & Reopen from Single-Instance Signal
    # ------------------------------------------------------------------
    if ($mainWin) {
        [void][WinDesktopTestHelper]::PostMessage($mainWin.Handle, [WinDesktopTestHelper]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
    }
    if ($ctrlWin) {
        [void][WinDesktopTestHelper]::PostMessage($ctrlWin.Handle, [WinDesktopTestHelper]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero)
    }
    Start-Sleep -Seconds 2
    $stillRunningAfterClose = $null -ne (Get-Process -Id $desktopProcOnline.Id -ErrorAction SilentlyContinue)
    $visibleAfterClose = @([WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOnline.Id) | Where-Object { $_.Visible }).Count
    $launcherStillUp = $false
    try { $launcherStillUp = [bool](Invoke-RestMethod "http://127.0.0.1:$QaPort/api/local/health" -TimeoutSec 2).ok } catch {}

    # Measure tray/background resource usage
    $results.resources.hiddenInTray = Measure-InstanceResources $desktopProcOnline.Id (Join-Path $qaOnlineDir "desktop-webview")

    # Restore hidden window via re-launch signal
    $restoreProc = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir) -PassThru -Wait
    Start-Sleep -Seconds 1
    $visibleAfterRestore = @([WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOnline.Id) | Where-Object { $_.Visible }).Count

    $results.tests.closeToTrayAndRestore = @{
        pass = $stillRunningAfterClose -and ($visibleAfterClose -eq 0) -and $launcherStillUp -and ($visibleAfterRestore -ge 1)
        stillRunningAfterClose = $stillRunningAfterClose
        visibleAfterClose = $visibleAfterClose
        launcherStillUp = $launcherStillUp
        visibleAfterRestore = $visibleAfterRestore
    }

    # ------------------------------------------------------------------
    # Test 5: Active Tasks Detection Snapshot + Quit Desktop Shell ONLY (--quit-desktop keeps local service alive!)
    # ------------------------------------------------------------------
    $dotStatus = @{
        pid = $mockLauncherProc.Id
        machineID = "qa-machine-0001"
        workspaceId = "qa-workspace-0001"
        executions = @{ "dot-qa-active-1" = "running" }
    } | ConvertTo-Json -Depth 4
    Write-Utf8 (Join-Path $qaOnlineDir "state\dot-status.json") $dotStatus
    Write-Utf8 (Join-Path $qaOnlineDir "state\happy\daemon.state.json") (@{ pid = $mockLauncherProc.Id; httpPort = $qaDaemonPort } | ConvertTo-Json)
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$QaPort/qa/set-active?n=1" -TimeoutSec 2 | Out-Null

    # Reopen control panel so it reflects the active task count & capture screenshot
    Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--open-control") -PassThru -Wait | Out-Null
    Start-Sleep -Seconds 3
    $winsActive = [WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOnline.Id)
    $ctrlWinActive = $winsActive | Where-Object { $_.Visible -and $_.Title -like "*设置与诊断*" } | Select-Object -First 1
    if ($ctrlWinActive) {
        $shot3 = Join-Path $ArtifactsDir "03-control-active-tasks.png"
        [void][WinDesktopTestHelper]::SetForegroundWindow($ctrlWinActive.Handle)
        Start-Sleep -Milliseconds 400
        if (Capture-WindowScreenshot $ctrlWinActive.Handle $shot3) {
            $results.screenshots.controlActiveTasks = $shot3
        }
    }

    # Quit desktop shell ONLY -> desktop exits cleanly, mock launcher & active tasks stay untouched!
    $quitProc = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--quit-desktop") -PassThru -Wait
    Start-Sleep -Seconds 1
    $desktopExited = $null -eq (Get-Process -Id $desktopProcOnline.Id -ErrorAction SilentlyContinue)
    $launcherSurvivedQuit = $false
    try { $launcherSurvivedQuit = [bool](Invoke-RestMethod "http://127.0.0.1:$QaPort/api/local/health" -TimeoutSec 2).ok } catch {}
    $stopCallsAfterShellQuit = (Read-Utf8Safe $markerFile).Trim()
    $results.tests.quitDesktopOnlyPreservesService = @{
        pass = $desktopExited -and $launcherSurvivedQuit -and ($stopCallsAfterShellQuit -notmatch "stop\.ps1")
        quitExitCode = $quitProc.ExitCode
        desktopExited = $desktopExited
        launcherSurvivedQuit = $launcherSurvivedQuit
        scriptCalls = $stopCallsAfterShellQuit
    }
    $desktopProcOnline = $null

    # ------------------------------------------------------------------
    # Test 6: Remote / Main WebView Security Isolation Probe (Zero Tauri IPC!)
    # ------------------------------------------------------------------
    $secProbeCfg = Get-Content -Raw (Join-Path $qaOnlineDir "config.json") | ConvertFrom-Json
    $secProbeCfg.formalWebUrl = "http://127.0.0.1:$QaPort/qa/security-probe"
    $secProbeCfg.remoteOrigin = "http://127.0.0.1:$QaPort"
    Write-Utf8 (Join-Path $qaOnlineDir "config.json") ($secProbeCfg | ConvertTo-Json -Depth 4)

    $probeResultFile = Join-Path $qaOnlineDir "security-probe-result.json"
    if (Test-Path $probeResultFile) { Remove-Item -Force $probeResultFile }

    $desktopProcSec = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--no-auto-start-service") -PassThru
    Wait-ConnectionPanel $desktopProcSec
    Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir) -PassThru -Wait | Out-Null
    $probeReceived = $false
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 300
        if (Test-Path $probeResultFile) { $probeReceived = $true; break }
    }
    Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--quit-desktop") -PassThru -Wait | Out-Null
    Start-Sleep -Milliseconds 600
    if ($desktopProcSec -and (-not $desktopProcSec.HasExited)) {
        Stop-Process -Id $desktopProcSec.Id -Force -ErrorAction SilentlyContinue
    }
    $probeData = if ($probeReceived) { Get-Content -Raw $probeResultFile | ConvertFrom-Json } else { $null }
    $results.tests.remoteWebviewZeroPrivilegeIpc = @{
        pass = $probeReceived -and ($probeData.hasGlobalTauri -eq $false) -and ($probeData.customCommandBlocked -eq $true) -and ($probeData.coreCommandBlocked -eq $true)
        probeReceived = $probeReceived
        probeData = $probeData
    }

    # ------------------------------------------------------------------
    # Test 7: Offline / Unreachable Mode & Automatic Recovery Control Window + Screenshot
    # ------------------------------------------------------------------
    $desktopProcOffline = Start-Process -FilePath $qaExeOffline -ArgumentList @("--install-dir", $qaOfflineDir, "--no-auto-start-service") -PassThru
    $offMainWin = $null
    $offCtrlWin = $null
    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 300
        $wins = [WinDesktopTestHelper]::GetProcessWindows([uint32]$desktopProcOffline.Id)
        if (-not $offMainWin) { $offMainWin = $wins | Where-Object { $_.Visible -and $_.Title -like "Happy (*" -and $_.Title -notlike "*设置与诊断*" } | Select-Object -First 1 }
        if (-not $offCtrlWin) { $offCtrlWin = $wins | Where-Object { $_.Visible -and $_.Title -like "*设置与诊断*" } | Select-Object -First 1 }
        if ($offCtrlWin) { break }
    }
    if ($offCtrlWin) {
        $shot5 = Join-Path $ArtifactsDir "05-offline-recovery-control.png"
        [void][WinDesktopTestHelper]::SetForegroundWindow($offCtrlWin.Handle)
        Start-Sleep -Milliseconds 400
        if (Capture-WindowScreenshot $offCtrlWin.Handle $shot5) {
            $results.screenshots.offlineRecoveryControl = $shot5
        }
    }
    Start-Process -FilePath $qaExeOffline -ArgumentList @("--install-dir", $qaOfflineDir, "--quit-desktop") -PassThru -Wait | Out-Null
    Start-Sleep -Milliseconds 600
    if ($desktopProcOffline -and (-not $desktopProcOffline.HasExited)) {
        Stop-Process -Id $desktopProcOffline.Id -Force -ErrorAction SilentlyContinue
    }
    $desktopProcOffline = $null
    $results.tests.offlineGracefulRecovery = @{
        pass = ($null -eq $offMainWin) -and ($null -ne $offCtrlWin)
        offlineMainOpened = ($null -ne $offMainWin)
        recoveryControlOpened = ($null -ne $offCtrlWin)
    }

    # ------------------------------------------------------------------
    # Test 8: Isolated Per-Instance Autostart Registry Toggle & Clean Removal
    # ------------------------------------------------------------------
    $runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
    $regName = "HappyDesktop_$qaInstanceName"
    $fakeCmd = "`"$qaExeOnline`" --install-dir `"$qaOnlineDir`" --start-hidden"
    Set-ItemProperty -Path $runKey -Name $regName -Value $fakeCmd
    $cfgWithAuto = (& $qaExeOnline --install-dir $qaOnlineDir --print-resolved-config 2>&1 | Out-String) | ConvertFrom-Json
    $enabledDetected = [bool]$cfgWithAuto.autostart.enabled
    $disProc = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--disable-autostart") -PassThru -Wait
    $disableExit = $disProc.ExitCode
    $afterProp = Get-ItemProperty -Path $runKey -Name $regName -ErrorAction SilentlyContinue
    $cfgAfterDisable = (& $qaExeOnline --install-dir $qaOnlineDir --print-resolved-config 2>&1 | Out-String) | ConvertFrom-Json
    $results.tests.perInstanceAutostart = @{
        pass = $enabledDetected -and ($disableExit -eq 0) -and ($null -eq $afterProp) -and ($cfgAfterDisable.autostart.enabled -eq $false)
        registryValueName = $regName
        detectedWhenSet = $enabledDetected
        removedCleanly = ($null -eq $afterProp)
    }

    # ------------------------------------------------------------------
    # Test 8b: Start-Hidden Background Tray Mode Resource Footprint (0 WebView2 processes!)
    # ------------------------------------------------------------------
    $hiddenProc = Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--start-hidden", "--no-auto-start-service") -PassThru
    Start-Sleep -Seconds 3
    $hiddenVisibleCount = @([WinDesktopTestHelper]::GetProcessWindows([uint32]$hiddenProc.Id) | Where-Object { $_.Visible }).Count
    $results.resources.startHiddenTrayIdle = Measure-InstanceResources $hiddenProc.Id (Join-Path $qaOnlineDir "desktop-webview")
    $hiddenResPass = ($hiddenVisibleCount -eq 0) -and ($results.resources.startHiddenTrayIdle.processCount -eq 1)
    Start-Process -FilePath $qaExeOnline -ArgumentList @("--install-dir", $qaOnlineDir, "--quit-desktop") -PassThru -Wait | Out-Null
    Start-Sleep -Milliseconds 500
    if (-not $hiddenProc.HasExited) { Stop-Process -Id $hiddenProc.Id -Force -ErrorAction SilentlyContinue }
    $results.tests.startHiddenZeroWebviewIdle = @{
        pass = $hiddenResPass
        visibleWindows = $hiddenVisibleCount
        processCount = $results.resources.startHiddenTrayIdle.processCount
        workingSetMB = $results.resources.startHiddenTrayIdle.totalWorkingSetMB
        privateMB = $results.resources.startHiddenTrayIdle.totalPrivateMB
    }

    # ------------------------------------------------------------------
    # Test 9: Desktop Log Secret Redaction Audit
    # ------------------------------------------------------------------
    $logPath = Join-Path $qaOnlineDir "logs\desktop.log"
    $logText = Read-Utf8Safe $logPath
    $secretLeak = $logText -match "(sk-[A-Za-z0-9]{12,}|hsvc1\.|token=|api_key=|password=|recovery=)"
    $results.tests.desktopLogClean = @{
        pass = (Test-Path $logPath) -and (-not $secretLeak)
        logBytes = if (Test-Path $logPath) { (Get-Item $logPath).Length } else { 0 }
        secretLeakDetected = [bool]$secretLeak
    }

    $allPassed = $true
    foreach ($k in $results.tests.Keys) {
        if (-not $results.tests[$k].pass) { $allPassed = $false }
    }
    $results.allPassed = $allPassed

    $reportFile = Join-Path $ArtifactsDir "verify-report.json"
    Write-Utf8 $reportFile (($results | ConvertTo-Json -Depth 8) + "`n")
    Write-Output ($results | ConvertTo-Json -Depth 8)

    if (-not $allPassed) { exit 1 }
} finally {
    # Always clean up QA processes and QA registry entry; never touch real instances!
    if ($desktopProcOnline -and (-not $desktopProcOnline.HasExited)) {
        try { & $qaExeOnline --install-dir $qaOnlineDir --quit-desktop 2>$null | Out-Null } catch {}
        Start-Sleep -Milliseconds 400
        if (-not $desktopProcOnline.HasExited) { Stop-Process -Id $desktopProcOnline.Id -Force -ErrorAction SilentlyContinue }
    }
    if ($desktopProcOffline -and (-not $desktopProcOffline.HasExited)) {
        try { & $qaExeOffline --install-dir $qaOfflineDir --quit-desktop 2>$null | Out-Null } catch {}
        Start-Sleep -Milliseconds 400
        if (-not $desktopProcOffline.HasExited) { Stop-Process -Id $desktopProcOffline.Id -Force -ErrorAction SilentlyContinue }
    }
    if ($mockLauncherProc -and (-not $mockLauncherProc.HasExited)) {
        Stop-Process -Id $mockLauncherProc.Id -Force -ErrorAction SilentlyContinue
    }
    Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "HappyDesktop_$qaInstanceName" -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "HappyDesktop_$qaOfflineInstanceName" -ErrorAction SilentlyContinue
    if (-not $KeepTemp) {
        Start-Sleep -Milliseconds 500
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
