# WSL2 `user@1000.service` 与 `happy-worker-recovery` 防复发配置模板

本目录保存 4090Wsl2 系统级模板文件，避免以下两类开机/运行故障复发：

1. **`happy-worker-recovery.service` 开机双缺陷**：
   - root 持锁时不对非 root 锁（`expectedUid != 0`，如 `/run/user/1000/testloop-release-switch.lock`）传 `O_CREAT`，杜绝 `ProtectSystem=strict` 报 `EROFS` 或建出 `uid=0` 毒锁触发 `RELEASE_LOCK_CHANGED`。
   - `worker-release.py --recovery-apply` 以及 `ExecStartPost`（`history-rotation.py --apply`、`stack-snapshots.py --apply`）在遇到 `WORKER_NOT_STABLE` 或缺失非 root 用户运行时锁导致 `FileNotFoundError` 时，输出标准跳过 JSON（如 `{"retained": "...", "deletedBytes": 0}`）并以退出码 `0` 退出。
   - `happy-worker-recovery.timer` 将 `OnActiveSec` 调整为 `6min`，避开 300s Worker 稳定观察窗口。
2. **WSL2 `user@1000.service` 掉线防复发**：
   - drop-in 允许 `user@1000.service` 异常退出后自动拉起（不加任何清 cgroup 的 `ExecStartPre`）。
   - watchdog timer + service 周期巡检 `user@1000.service` 状态与 `/run/user/1000/bus`，仅在非过渡态且异常时执行 `reset-failed` + `start` 并按需幂等补 `loginctl enable-linger dev`。

## 模板文件与目标安装路径

| 仓库模板（`deploy/automation/`） | 目标安装路径 | 权限 / 属主 |
| --- | --- | --- |
| `user-1000-wsl-recovery.conf` | `/etc/systemd/system/user@1000.service.d/10-wsl-recovery.conf` | `0644` `root:root` |
| `user1000-watchdog.service` | `/etc/systemd/system/user1000-watchdog.service` | `0644` `root:root` |
| `user1000-watchdog.timer` | `/etc/systemd/system/user1000-watchdog.timer` | `0644` `root:root` |
| `happy-worker-recovery.timer` | `/etc/systemd/system/happy-worker-recovery.timer` | `0644` `root:root` |
| `worker-release.py` / `history-rotation.py` / `stack-snapshots.py` | `/usr/local/lib/happy-worker-recovery/`（同步更新 `SHA256SUMS`） | `0644` `root:root` |

## 安装步骤（仅 root 维护员按授权执行）

```bash
# 1. 安装 user@1000.service 恢复 drop-in（严禁添加 ExecStartPre 清 cgroup）
install -d -m 0755 -o root -g root /etc/systemd/system/user@1000.service.d
install -m 0644 -o root -g root \
  deploy/automation/user-1000-wsl-recovery.conf \
  /etc/systemd/system/user@1000.service.d/10-wsl-recovery.conf

# 2. 安装 watchdog 单元与更新 happy-worker-recovery.timer
install -m 0644 -o root -g root \
  deploy/automation/user1000-watchdog.service \
  deploy/automation/user1000-watchdog.timer \
  deploy/automation/happy-worker-recovery.timer \
  /etc/systemd/system/

# 3. 同步 /usr/local/lib/happy-worker-recovery/ 下脚本并重新生成 SHA256SUMS
# （须在持锁检查与主干 SHA 核验后按 DEPLOY.md 流程执行）

# 4. 重载并启用 watchdog timer
systemctl daemon-reload
systemctl enable --now user1000-watchdog.timer
```

## 验证命令

```bash
# 语法与单元配置校验
systemd-analyze verify \
  user@1000.service \
  /etc/systemd/system/user1000-watchdog.service \
  /etc/systemd/system/user1000-watchdog.timer \
  /etc/systemd/system/happy-worker-recovery.service \
  /etc/systemd/system/happy-worker-recovery.timer

# 核对 drop-in 生效内容（确认无 ExecStartPre）
systemctl cat user@1000.service

# 核对 timer 计划与触发间隔
systemctl list-timers --all user1000-watchdog.timer happy-worker-recovery.timer

# 手动跑一次 watchdog 并核对日志与运行态（幂等，健康时直接退出 0）
systemctl start user1000-watchdog.service
journalctl -u user1000-watchdog.service -n 20 --no-pager
systemctl show -p ActiveState,SubState user@1000.service
ls -la /run/user/1000/bus /run/user/1000/testloop-release-switch.lock

# 核对 happy-worker-recovery 执行日志
journalctl -u happy-worker-recovery.service -n 30 --no-pager
```
