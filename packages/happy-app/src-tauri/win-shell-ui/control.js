(function () {
  'use strict';

  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== 'function') {
    document.body.textContent = '仅可在 Happy Desktop 可信本机窗口中运行。';
    return;
  }

  const invoke = (cmd, args) => internals.invoke(cmd, args || {});
  async function listenEvent(eventName, handler) {
    if (typeof internals.transformCallback !== 'function') return;
    const cbId = internals.transformCallback(handler);
    try {
      await invoke('plugin:event|listen', {
        event: eventName,
        target: { kind: 'WebviewWindow', label: 'control' },
        handler: cbId,
      });
    } catch (_) {
      // Fallback: manual refresh & button flows still operate normally
    }
  }
  let pendingConfirmAction = null;
  let busy = false;
  let currentStatus;

  const $ = (id) => document.getElementById(id);

  function setFeedback(text, isError) {
    const bar = $('feedbackBar');
    if (!text) {
      bar.classList.add('hidden');
      bar.textContent = '';
      return;
    }
    bar.textContent = text;
    bar.classList.remove('hidden');
    bar.classList.toggle('err', Boolean(isError));
  }

  function setBadge(el, text, cls) {
    el.textContent = text;
    el.className = 'badge' + (cls ? ' ' + cls : '');
  }

  function showConfirm(action, message) {
    pendingConfirmAction = action;
    const uninstall = action === 'uninstall';
    $('confirmTitle').textContent = uninstall ? '确认卸载此安装目录的 Happy？' : '检测到进行中的活动任务';
    $('btnConfirmProceed').textContent = uninstall ? '确认卸载并保留数据' : '我已确认，继续执行';
    $('confirmMessage').textContent = message || '存在进行中的活动任务，请确认是否继续操作。';
    $('confirmBanner').classList.remove('hidden');
    $('confirmBanner').scrollIntoView({ block: 'nearest' });
    $('btnConfirmCancel').focus();
  }

  function clearConfirm() {
    pendingConfirmAction = null;
    $('confirmBanner').classList.add('hidden');
    $('confirmMessage').textContent = '';
  }

  function setButtonsBusy(flag) {
    busy = flag;
    $('btnUninstall').disabled = flag || currentStatus?.config.runtimeMode !== 'windows';
    const ids = [
      'btnStartService', 'btnStartWorker', 'btnRestartService',
      'btnStopService', 'btnRepairAcl', 'btnRefresh',
      'btnPickDir', 'btnCheckUpdate', 'btnPrepUpgradeStop',
      'btnQuitShellOnly', 'btnQuitAndStop'
    ];
    for (const id of ids) {
      const el = $(id);
      if (el) el.disabled = flag;
    }
  }

  function renderStatus(snap) {
    if (!snap || !snap.config) return;
    const cfg = snap.config;
    currentStatus = snap;
    $('btnUninstall').disabled = busy || cfg.runtimeMode !== 'windows';
    $('headerTitle').textContent = 'Happy 本机状态与设置 · ' + cfg.instanceName;
    $('headerMeta').textContent =
      '安装目录：' + cfg.installDir + ' ｜ 模式：' + cfg.runtimeMode + ' ｜ 回环端口：' + cfg.port;

    const sev = snap.diagnosisSeverity === 'ok' ? 'ok' : (snap.diagnosisSeverity === 'error' ? 'err' : 'warn');
    setBadge($('diagBadge'), snap.diagnosisTitle || '未知', sev);
    $('diagDetail').textContent = snap.diagnosisDetail || '';

    $('stLauncher').textContent = snap.launcherPortConflict
      ? ('端口冲突 (' + cfg.port + ')')
      : (snap.launcherRunning ? ('运行中 (PID ' + (snap.launcherPid || '-') + ')') : '已停止');

    let workerTxt = '未启动';
    if (snap.workerRunning) {
      workerTxt = '运行中 (PID ' + (snap.workerPid || '-') + (snap.relayConnected ? ' · 已连 Relay' : ' · 连接中') + ')';
    } else if (cfg.launcherIntent && cfg.launcherIntent.workerDesired === 'stopped') {
      workerTxt = '已停止';
    } else if (!snap.paired) {
      workerTxt = '待配对';
    }
    $('stWorker').textContent = workerTxt;

    $('stRemote').textContent = snap.remoteStatusText || (snap.remoteReachable ? '在线' : '离线');

    const tasks = snap.activeTasks || { activeCount: 0, details: [] };
    $('stTasks').textContent = tasks.activeCount > 0
      ? (tasks.activeCount + ' 个进行中')
      : '空闲 (0)';

    $('stAcl').textContent = snap.aclOk ? '正常（仅当前用户）' : '受损（请点修复权限）';

    if (snap.hostedDotWorkspaceId) {
      $('stDot').textContent = snap.hostedDotError
        ? ('异常：' + snap.hostedDotError)
        : ('已就绪 (' + snap.hostedDotWorkspaceId.slice(0, 12) + ')');
    } else {
      $('stDot').textContent = snap.hostedDotError ? ('未就绪：' + snap.hostedDotError) : '未启用或待启动';
    }

    $('projectDirDisplay').value = cfg.windowsProjectDir || '';

    const auto = snap.autostart || { enabled: false, registryValueName: '' };
    $('chkAutostart').checked = Boolean(auto.enabled);
    $('autostartDetail').textContent = auto.enabled
      ? ('已启用（用户注册表键：' + auto.registryValueName + '，登录后静默驻留托盘）')
      : ('未启用（开启后写入当前用户 HKCU 启动项：' + auto.registryValueName + '）');

    $('verPackage').textContent = cfg.installedPackageVersion || 'unknown';
    $('verDesktop').textContent = cfg.desktopShellVersion || '0.1.0';
    $('verManifestUrl').textContent = cfg.updateManifestUrl || '未配置';
  }

  function renderUpdate(res) {
    if (!res) return;
    const badge = $('updateBadge');
    const dlBtn = $('btnDownloadUpdate');
    const prepBtn = $('btnPrepUpgradeStop');
    const notesBox = $('updateNotes');

    if (res.status === 'update_available') {
      setBadge(badge, '发现新版本 ' + (res.latestVersion || ''), 'warn');
      dlBtn.classList.remove('hidden');
      prepBtn.classList.remove('hidden');
    } else if (res.status === 'up_to_date') {
      setBadge(badge, '已是最新', 'ok');
      dlBtn.classList.add('hidden');
      prepBtn.classList.add('hidden');
    } else if (res.status === 'not_published') {
      setBadge(badge, '站点暂未发布清单', '');
      dlBtn.classList.add('hidden');
      prepBtn.classList.add('hidden');
    } else if (res.status === 'untrusted') {
      setBadge(badge, '来源不受信任（已拦截）', 'err');
      dlBtn.classList.add('hidden');
      prepBtn.classList.add('hidden');
    } else {
      setBadge(badge, '离线 / 不可达', 'warn');
      dlBtn.classList.add('hidden');
      prepBtn.classList.add('hidden');
    }

    let msg = res.message || '';
    if (res.downloadSha256) {
      msg += ' SHA-256: ' + res.downloadSha256.slice(0, 16) + '…';
    }
    $('updateMessage').textContent = msg;

    if (res.notes) {
      notesBox.textContent = res.notes;
      notesBox.classList.remove('hidden');
    } else {
      notesBox.textContent = '';
      notesBox.classList.add('hidden');
    }
  }

  async function refreshStatus(liveProbe) {
    try {
      const snap = await invoke('get_desktop_status', { liveProbe: Boolean(liveProbe) });
      renderStatus(snap);
    } catch (err) {
      setFeedback('刷新状态失败：' + String(err), true);
    }
  }

  async function runServiceCommand(cmd, args, confirmKey) {
    if (busy) return;
    setButtonsBusy(true);
    clearConfirm();
    setFeedback('正在执行操作，请稍候…', false);
    try {
      const res = await invoke(cmd, args || {});
      if (res && res.requiresConfirmation) {
        setFeedback('', false);
        showConfirm(confirmKey, res.message);
      } else if (res && res.ok) {
        setFeedback(res.message || '操作已完成。', false);
      } else {
        setFeedback(((res && res.message) || '操作失败。') + ' 请刷新状态，检查日志和端口后重试。', true);
      }
      await refreshStatus(false);
    } catch (err) {
      setFeedback('执行失败：' + String(err), true);
    } finally {
      setButtonsBusy(false);
    }
  }

  async function runUpdateCheck() {
    setFeedback('正在校验受信任 HTTPS 版本清单…', false);
    try {
      const res = await invoke('check_for_updates');
      renderUpdate(res);
      setFeedback('', false);
    } catch (err) {
      setFeedback('版本检查异常：' + String(err), true);
    }
  }

  $('btnOpenMain').addEventListener('click', () => {
    invoke('open_main_entry', { target: 'auto' }).catch((e) => setFeedback(String(e), true));
  });
  $('btnHideTray').addEventListener('click', () => {
    invoke('hide_to_tray').catch((e) => setFeedback(String(e), true));
  });
  $('btnStartService').addEventListener('click', () => {
    runServiceCommand('start_local_service', { startWorker: false }, null);
  });
  $('btnStartWorker').addEventListener('click', () => {
    runServiceCommand('start_local_service', { startWorker: true }, null);
  });
  $('btnRestartService').addEventListener('click', () => {
    runServiceCommand('restart_local_service', { force: false }, 'restart_service');
  });
  $('btnStopService').addEventListener('click', () => {
    runServiceCommand('stop_local_service', { workerOnly: false, force: false }, 'stop_service');
  });
  $('btnRepairAcl').addEventListener('click', () => {
    runServiceCommand('repair_local_acl', {}, null);
  });
  $('btnRefresh').addEventListener('click', async () => {
    setButtonsBusy(true);
    setFeedback('正在刷新实时探测…', false);
    await refreshStatus(true);
    setFeedback('状态已刷新。', false);
    setButtonsBusy(false);
  });

  $('btnOpenSetup').addEventListener('click', () => {
    invoke('open_main_entry', { target: 'setup' }).catch((e) => setFeedback(String(e), true));
  });
  $('btnOpenConsole').addEventListener('click', () => {
    invoke('open_main_entry', { target: 'console' }).catch((e) => setFeedback(String(e), true));
  });
  $('btnOpenFormalBrowser').addEventListener('click', () => {
    invoke('open_in_browser', { target: 'formal' }).catch((e) => setFeedback(String(e), true));
  });
  $('btnOpenLogs').addEventListener('click', () => {
    invoke('open_logs_directory')
      .then((dir) => setFeedback('已打开日志目录：' + dir, false))
      .catch((e) => setFeedback(String(e), true));
  });

  $('btnPickDir').addEventListener('click', async () => {
    if (busy) return;
    setButtonsBusy(true);
    try {
      const res = await invoke('select_and_save_project_dir');
      if (res && !res.cancelled && res.selectedPath) {
        $('projectDirDisplay').value = res.selectedPath;
        setFeedback('已更新授权工作目录：' + res.selectedPath, false);
        await refreshStatus(false);
      }
    } catch (err) {
      setFeedback('选择目录失败：' + String(err), true);
    } finally {
      setButtonsBusy(false);
    }
  });

  $('chkAutostart').addEventListener('change', async (ev) => {
    const desired = Boolean(ev.target.checked);
    try {
      const st = await invoke('set_autostart_enabled', { enabled: desired });
      $('chkAutostart').checked = Boolean(st.enabled);
      setFeedback(st.enabled ? '已开启当前实例开机自启（后台驻留托盘）。' : '已关闭当前实例开机自启。', false);
      await refreshStatus(false);
    } catch (err) {
      $('chkAutostart').checked = !desired;
      setFeedback('更新开机自启失败：' + String(err), true);
    }
  });

  $('btnCheckUpdate').addEventListener('click', runUpdateCheck);
  $('btnDownloadUpdate').addEventListener('click', () => {
    invoke('open_trusted_update_download')
      .then(() => setFeedback('已在系统浏览器打开受信下载链接。下载完成后请按原目录覆盖安装。', false))
      .catch((e) => setFeedback(String(e), true));
  });
  $('btnPrepUpgradeStop').addEventListener('click', () => {
    runServiceCommand('stop_local_service', { workerOnly: false, force: false }, 'stop_service');
  });

  $('btnQuitShellOnly').addEventListener('click', () => {
    invoke('quit_desktop_only').catch((e) => setFeedback(String(e), true));
  });
  $('btnQuitAndStop').addEventListener('click', () => {
    runServiceCommand('quit_and_stop_service', { force: false }, 'quit_and_stop');
  });

  $('btnUninstall').addEventListener('click', () => {
    if (busy || !currentStatus) return;
    const { config, activeTasks } = currentStatus;
    showConfirm('uninstall', (activeTasks.activeCount ? '有活动任务，请等任务完成后再卸载。' : '') +
      '将停止本实例、退出客户端并移除程序、自启动和快捷方式。保留配置、身份、会话和工作区。目录 ' + config.installDir);
  });
  $('btnConfirmCancel').addEventListener('click', clearConfirm);
  $('btnConfirmProceed').addEventListener('click', () => {
    const action = pendingConfirmAction;
    clearConfirm();
    if (action === 'uninstall') {
      if (busy) return;
      setButtonsBusy(true);
      invoke('uninstall_local_client', { confirmed: true })
        .then(() => setFeedback('已打开卸载窗口，请在那里查看进度和结果。'))
        .catch(e => setFeedback(String(e), true))
        .finally(() => setButtonsBusy(false));
    } else if (action === 'stop_service') {
      runServiceCommand('stop_local_service', { workerOnly: false, force: true }, null);
    } else if (action === 'restart_service') {
      runServiceCommand('restart_local_service', { force: true }, null);
    } else if (action === 'quit_and_stop') {
      runServiceCommand('quit_and_stop_service', { force: true }, null);
    }
  });

  void listenEvent('desktop:service-result', ({ payload }) => setFeedback(payload.message, !payload.ok));
  void listenEvent('desktop:status-updated', (ev) => {
    if (ev && ev.payload) renderStatus(ev.payload);
  });
  void listenEvent('desktop:confirm-action', (ev) => {
    const p = ev && ev.payload;
    if (p && p.action) showConfirm(p.action, p.message);
  });
  void listenEvent('desktop:trigger-update-check', () => {
    void runUpdateCheck();
  });

  void refreshStatus(false);
  void runUpdateCheck();
})();
