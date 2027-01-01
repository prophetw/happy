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
      setFeedback('无法订阅本机状态，请重新打开设置。', true);
    }
  }
  let pendingConfirmAction = null;
  let busy = false;
  let currentStatus;
  let updateBuild;
  let checking = false;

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
    $('confirmTitle').textContent = uninstall ? '确认卸载此安装目录的 Happy？' : '确认中断本机任务或会话？';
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
    flag = flag || Boolean(currentStatus?.restarting);
    $('btnOpenMain').disabled = flag;
    $('btnUninstall').disabled = flag || currentStatus?.config.runtimeMode !== 'windows';
    const ids = [
      'btnStartService', 'btnRestartService',
      'btnStopService', 'btnRepairAcl', 'btnRefresh',
      'btnPickDir', 'btnCheckUpdate', 'btnInstallUpdate',
      'btnQuitAndStop'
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
    const online = snap.connection === 'online';
    const unpaired = snap.connection === 'unpaired';
    const dotError = snap.hostedDotError || '';
    const pending = snap.restarting || dotError === 'local_connecting';
    const stopped = !snap.launcherRunning || !snap.workerRunning;
    const fault = !pending && (snap.launcherPortConflict || !snap.aclOk || dotError || stopped);
    const tasks = snap.activeTasks?.activeCount || 0;
    $('hero').dataset.state = snap.connection;
    $('headline').textContent = online ? '已在线' : unpaired ? '未配对' : fault ? '连接异常' : '正在连接';
    $('summary').textContent = online
      ? (tasks ? '这台电脑正在处理 ' + tasks + ' 个任务。' : '这台电脑已就绪，可以开始工作。')
      : unpaired ? '连接你的 Happy 账号，即可在这台电脑上运行任务。'
      : snap.restarting ? '正在恢复本机服务，连接后会自动更新。'
      : !snap.aclOk ? '本机目录权限异常，请在诊断详情中修复。'
      : snap.launcherPortConflict ? '本机服务无法启动，请查看诊断详情。'
      : fault ? (stopped ? '本机服务已停止，恢复后即可继续工作。' : '暂时无法连接，请查看诊断详情。')
      : '正在等待这台电脑上线，连接后会自动更新。';

    const recover = !online && !unpaired && stopped && !snap.restarting;
    $('btnOpenMain').classList.toggle('hidden', recover);
    $('btnOpenMain').textContent = unpaired ? '配对这台电脑' : '打开 Happy';
    $('btnStartService').classList.toggle('hidden', !recover);
    $('btnRestartService').classList.toggle('hidden', unpaired || recover);
    setButtonsBusy(busy);
    const waiting = '正在连接';
    $('stLauncher').textContent = snap.restarting ? waiting : snap.launcherPortConflict ? '端口冲突'
      : snap.launcherRunning ? '运行中 · ' + (snap.launcherPid || '—') : '已停止';
    $('stWorker').textContent = snap.restarting ? waiting : snap.workerRunning
      ? '运行中 · ' + (snap.workerPid || '—') : unpaired ? '未配对' : '未启动';
    $('stRelay').textContent = snap.restarting ? waiting : snap.relayConnected ? '已连接' : '未连接';
    $('stTasks').textContent = String(tasks);
    $('stAcl').textContent = snap.aclOk ? '正常' : '需修复';
    $('stDot').textContent = pending ? waiting : dotError ? '连接异常'
      : snap.hostedDotWorkspaceId ? '已就绪' : !snap.dotEnabled ? '未启用' : stopped ? '未启动' : waiting;
    $('diagDetail').textContent = pending ? '' : dotError || (fault && !online && !unpaired ? snap.diagnosisDetail : '');
    $('stRemote').textContent = snap.remoteStatusText || '';
    $('headerMeta').textContent = '安装目录  ' + cfg.installDir;
    $('projectDirDisplay').textContent = $('projectDirDisplay').title = cfg.windowsProjectDir || '尚未设置';
    $('chkAutostart').checked = Boolean(snap.autostart?.enabled);
    $('currentBuild').textContent = cfg.installedBuildNumber ? '构建 ' + cfg.installedBuildNumber : '';
    $('verPackage').textContent = (cfg.installedPackageVersion || '未知') +
      (cfg.installedBuildNumber ? ' · 构建号 ' + cfg.installedBuildNumber : '');
  }

  function renderUpdate(res) {
    const available = res.status === 'update_available';
    updateBuild = available ? res.latestBuild : null;
    const label = {
      up_to_date: '无需更新', not_published: '尚未发布', offline: '暂时离线',
      untrusted: '已拦截不可信更新', invalid_manifest: '清单异常',
    };
    setBadge($('updateBadge'), available ? '发现新版本 · 构建 ' + updateBuild
      : label[res.status] || '检查失败', res.status === 'untrusted' ? 'err' : '');
    $('btnInstallUpdate').classList.toggle('hidden', !available);
    $('updateMessage').textContent = (available ? res.latestVersion + ' · ' : '') + res.message;
  }

  async function refreshStatus(liveProbe) {
    try {
      const snap = await invoke('get_desktop_status', { liveProbe: Boolean(liveProbe) });
      renderStatus(snap);
    } catch (err) {
      setFeedback('刷新状态失败：' + String(err), true);
    }
  }

  function showServiceFailure(res) {
    $('diagDetail').textContent = res?.message || '';
    setFeedback('服务操作未完成，请查看诊断详情。', true);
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
        setFeedback('', false);
      } else {
        showServiceFailure(res);
      }
    } catch (err) {
      showServiceFailure({ message: String(err) });
    } finally {
      setButtonsBusy(false);
    }
  }

  async function runUpdateCheck(show = true) {
    if (checking || busy) return;
    checking = true;
    $('btnCheckUpdate').disabled = true;
    $('btnInstallUpdate').disabled = true;
    try {
      const res = await invoke('check_for_updates');
      renderUpdate(res);
      show = show || res.status === 'untrusted';
      $('updateSummary').textContent = show || res.status === 'update_available' ? '' : $('updateBadge').textContent;
      if (show || res.status === 'update_available') {
        $('updateResult').classList.remove('hidden');
        $('updateResult').scrollIntoView({ block: 'nearest' });
      }
    } catch (err) {
      if (show) setFeedback('无法检查更新，请稍后重试。', true);
    } finally {
      checking = false;
      setButtonsBusy(busy);
    }
  }

  $('btnOpenMain').addEventListener('click', () => {
    invoke('open_main_entry').catch((e) => setFeedback(String(e), true));
  });
  $('btnHideTray').addEventListener('click', () => {
    invoke('hide_to_tray').catch((e) => setFeedback(String(e), true));
  });
  $('btnStartService').addEventListener('click', () => {
    runServiceCommand('start_local_service');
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
    setFeedback('', false);
    await refreshStatus(true);
    setButtonsBusy(false);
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

  $('btnCheckUpdate').addEventListener('click', () => runUpdateCheck());
  void listenEvent('desktop:update-progress', ({ payload }) => {
    $('updateMessage').textContent = payload;
  });
  $('btnInstallUpdate').addEventListener('click', async () => {
    if (!updateBuild || busy || checking) return;
    setButtonsBusy(true);
    setBadge($('updateBadge'), '正在升级至构建 ' + updateBuild, '');
    $('updateMessage').textContent = '正在准备下载…';
    try {
      await invoke('install_update', { build: updateBuild });
    } catch (err) {
      setBadge($('updateBadge'), '未执行升级', 'err');
      $('updateMessage').textContent = String(err);
      setButtonsBusy(false);
    }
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

  void listenEvent('desktop:service-result', ({ payload }) => payload.ok ? setFeedback('') : showServiceFailure(payload));
  const subscribed = listenEvent('desktop:status-updated', ({ payload }) => renderStatus(payload));
  void listenEvent('desktop:confirm-action', (ev) => {
    const p = ev && ev.payload;
    if (p && p.action) showConfirm(p.action, p.message);
  });
  void listenEvent('desktop:trigger-update-check', () => {
    void runUpdateCheck();
  });

  void subscribed.then(() => refreshStatus(false));
  void runUpdateCheck(false);
})();
