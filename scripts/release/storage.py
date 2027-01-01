"""Read-only accounting and deletion of explicitly owned, unchanged paths."""
from contextlib import contextmanager, ExitStack
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time

from artifacts import HOME, require, output, read, sha
from main import artifact_matches, inventory, write

STATE = HOME / '.local/state/happy-release'
TESTLOOP = STATE.parent / 'testloop-dot-releases'
LIVE = HOME / 'code/happy-local/web'
DOWNLOADS = HOME / '.local/share/happy-releases'
FIXED = HOME / '.local/share/happy-dev-8989/releases'
E2E = [HOME / 'code' / repo / '.e2e-artifacts' for repo in ('happy', 'testLoop')]
LIFECYCLE_CONFIG = HOME / '.config/testloop/dot-lifecycle.json'
TMPFS_SWITCH_LOCK = Path('/run/user') / str(os.getuid()) / 'testloop-release-switch.lock'
DAY = 86400
GIB = 1024 ** 3


def emit(**values):
    print(json.dumps(values, ensure_ascii=False), flush=True)


def free():
    return shutil.disk_usage(HOME).free


def _read_lifecycle_config():
    try:
        if LIFECYCLE_CONFIG.is_file() and not LIFECYCLE_CONFIG.is_symlink():
            s = LIFECYCLE_CONFIG.lstat()
            if s.st_uid == os.getuid() and s.st_size < 65536:
                data = json.loads(LIFECYCLE_CONFIG.read_bytes())
                if isinstance(data, dict):
                    return data
    except Exception:
        pass
    return {}


def _positive_number(raw, default):
    if raw is None or raw == '':
        return default
    try:
        val = float(raw)
        if val > 0 and val == val and val != float('inf'):
            return val
    except (TypeError, ValueError):
        pass
    return default


def low_space_status(free_bytes=None):
    cfg = _read_lifecycle_config()
    warn_gib = _positive_number(
        os.environ.get('DOT_LOW_SPACE_WARN_GIB') or os.environ.get('HAPPY_LOW_SPACE_WARN_GIB') or cfg.get('lowSpaceWarnGiB'),
        100.0,
    )
    crit_gib = _positive_number(
        os.environ.get('DOT_LOW_SPACE_CRIT_GIB') or os.environ.get('HAPPY_LOW_SPACE_CRIT_GIB') or cfg.get('lowSpaceCritGiB'),
        min(50.0, warn_gib),
    )
    if crit_gib > warn_gib:
        crit_gib = warn_gib
    avail = free() if free_bytes is None else free_bytes
    warn_bytes = int(warn_gib * GIB)
    crit_bytes = int(crit_gib * GIB)
    level = 'critical' if avail < crit_bytes else 'warning' if avail < warn_bytes else 'ok'
    return {
        'freeBytes': avail,
        'warnThresholdBytes': warn_bytes,
        'critThresholdBytes': crit_bytes,
        'level': level,
        'lowSpace': level != 'ok',
    }


def failed_retention_seconds(*, terminal=False):
    cfg = _read_lifecycle_config()
    hours = _positive_number(
        os.environ.get('DOT_FAILED_RETENTION_HOURS') or os.environ.get('HAPPY_FAILED_RETENTION_HOURS') or cfg.get('failedRetentionHours'),
        0.0 if terminal else 24.0,
    )
    return (hours if terminal else max(24.0, hours)) * 3600.0


def unpublished_8989_keep_count():
    """Keep newest 1-2 unreferenced unpublished 8989 builds within the 24h window (1 under critical low space, 2 otherwise)."""
    cfg = _read_lifecycle_config()
    raw = (
        os.environ.get('HAPPY_UNPUBLISHED_8989_KEEP')
        or os.environ.get('DOT_UNPUBLISHED_8989_KEEP')
        or cfg.get('unpublished8989Keep')
    )
    if raw is not None and raw != '':
        try:
            val = int(raw)
            if 1 <= val <= 10:
                return val
        except (TypeError, ValueError):
            pass
    return 1 if low_space_status()['level'] == 'critical' else 2


def replace_json(path, obj, mode=0o600):
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.{time.time_ns()}.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f, indent=2, ensure_ascii=False)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        dfd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    finally:
        if os.path.lexists(tmp):
            os.unlink(tmp)


def record_build_status(out, **fields):
    path = out / 'build-status.json'
    current = {}
    if path.is_file() and not path.is_symlink():
        try:
            current = read(path)
        except Exception:
            current = {}
    current.update(fields)
    current['updatedAt'] = time.time()
    replace_json(path, current)
    return current


def identity(path):
    s = path.lstat()
    require(path.resolve(strict=True) == path and s.st_uid == os.getuid(), '路径或所有者变化 ' + str(path))
    return [s.st_dev, s.st_ino]


def private(path):
    identity(path)
    require(path.is_dir() and not path.stat().st_mode & 0o077, '需要私有目录 ' + str(path))
    return path


def _allow_tmpfs_lock_create(path):
    p = Path(path)
    if p != TMPFS_SWITCH_LOCK:
        return False
    parent = p.parent
    try:
        ps = parent.lstat()
        return parent.resolve(strict=True) == parent and stat.S_ISDIR(ps.st_mode) and ps.st_uid == os.getuid()
    except OSError:
        return False


@contextmanager
def locked(paths, create=False):
    with ExitStack() as stack:
        for path in paths:
            allow_create = create or _allow_tmpfs_lock_create(path)
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | (os.O_CREAT if allow_create else 0), 0o600)
            stack.callback(os.close, fd)
            s = os.fstat(fd)
            require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and
                    identity(Path(path)) == [s.st_dev, s.st_ino], '锁文件不安全')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def du(paths):
    existing = [p for p in paths if os.path.lexists(p)]
    if not existing:
        return {}
    mac = sys.platform == 'darwin'
    flags = ['-skx'] if mac else ['-sx', '-B1', '--']
    rows = output('du', *flags, *existing, timeout=240).splitlines()
    return {Path(name): int(n) * (1024 if mac else 1) for n, name in (line.split('\t', 1) for line in rows)}


def usage(args):
    target, request = args.target, args.request
    paths = [STATE / target]
    if not args.out.is_relative_to(STATE / target):
        paths.append(args.out)
    if target == 'web':
        paths.extend([TESTLOOP / request, LIVE])
    elif target == '8989':
        paths.append(FIXED)
    elif not target.endswith('-ota'):
        paths.append(DOWNLOADS / target)
    return sum(du(paths).values())


@contextmanager
def report(args):
    # Failure to measure must never mask the result of a platform command.
    before = None
    start = None
    try:
        start = free()
        before = usage(args)
    except Exception as e:
        emit(measurementSkipped=str(e))
    ok = False
    try:
        yield
        ok = True
    finally:
        try:
            after = usage(args)
            emit(action=args.action, request=args.request, success=ok, freeBytes=free(), freeDeltaBytes=free()-start if start is not None else None,
                 allocatedDeltaBytes=after-before if before is not None else None,
                 addedAllocatedBytes=max(0, after-before+getattr(args, 'removed', 0)) if before is not None else None,
                 removedAllocatedBytes=getattr(args, 'removed', 0),
                 retained=getattr(args, 'reason', '等待独立验收' if ok else '操作未确认，保留现场'))
        except Exception as e:
            emit(action=args.action, success=ok, measurementSkipped=str(e))


def disk():
    paths = {}
    def children(parent, pattern, why):
        if not parent.exists():
            return
        for child in parent.iterdir():
            if re.fullmatch(pattern, child.name):
                paths[child] = why
    children(HOME, r'happy-release\..+', '历史工作区或多目标共享检出，不按目录清理')
    children(FIXED, '.+', '固定版本，需验收链和有效覆盖配置')
    children(DOWNLOADS, '.+', '交付、下载或历史材料')
    for p in E2E:
        paths[p] = '仅登记为可丢弃的测试输出可过期'
    paths[LIVE / '_expo'] = '缓存保护，需已退役清单'
    paths[LIVE / 'assets'] = '保留下载与资源'
    paths[HOME / '.local/share/happy-automation/releases'] = '系统 Worker 专用回退，不在本入口清理'
    paths[STATE.parent / 'happy-dot-builds'] = '单机暂存沿用自己的槽锁与回收脚本'
    paths[STATE] = '受管候选、验收与回退凭据'
    paths[TESTLOOP] = 'TestLoop 回执及冷备，由其管理'
    # Include legacy task outputs only when they actually contain a release.
    for d in STATE.parent.iterdir():
        if re.fullmatch('(dot|happy)-.+', d.name) and d != STATE and not d.is_symlink() and d.is_dir():
            if any((p.parent / 'manifest.json').is_file() for p in d.glob('*/release.json')):
                paths[d] = '既有任务目录，缺少本入口所有权'
    sizes = du(paths)
    for p, n in sizes.items():
        emit(path=str(p), allocatedBytes=n, retained=paths[p])
    alert = low_space_status()
    emit(scope='上述路径按 inode 去重，未含 Docker 层', allocatedBytes=sum(sizes.values()),
         freeBytes=alert['freeBytes'], lowSpace=alert['lowSpace'], lowSpaceLevel=alert['level'],
         warnThresholdBytes=alert['warnThresholdBytes'], critThresholdBytes=alert['critThresholdBytes'])


def _path_mentioned(text_bytes, target_str):
    pb = os.fsencode(target_str)
    return bool(re.search(b'(?:^|[\\s"\'=:,\\x00])' + re.escape(pb) + b'(?:$|[\\s"\'=:,/\\x00])', text_bytes))


def _lsof_mentions(lsof_bytes, target_str):
    pb = os.fsencode(target_str)
    for line in lsof_bytes.splitlines():
        if not line.startswith(b'n'):
            continue
        name = line[1:]
        if name == pb or name.startswith(pb + b'/'):
            return True
    return False


def idle(paths):
    """Recheck live references. Report only a boolean for private task data."""
    require(sys.platform == 'linux', '当前平台缺少 Linux 挂载和任务检查，保留候选')
    # A task can refer to the report directory without mentioning its runtime.
    paths = [str(p.parent if p.name == 'runtime' and p.parent.parent in E2E else p) for p in map(Path, paths)]
    mounts = output('findmnt', '-rn', '-o', 'TARGET,FSROOT', timeout=10)
    for row in mounts.splitlines():
        for field in row.split():
            field = re.sub(r'\\x([0-9a-fA-F]{2})', lambda m: chr(int(m[1], 16)), field)
            require(not any(Path(field).is_relative_to(p) for p in paths), '挂载或绑定源')
    ids = output('docker', 'ps', '-aq', '--no-trunc', timeout=20).split()
    if ids:
        sources = output('docker', 'inspect', '--format',
                         '{{.Name}} {{json .Mounts}}', *ids, timeout=25)
        for row in sources.splitlines():
            name, mounts = row.split(' ', 1)
            for mount in json.loads(mounts) or []:
                if not mount['Source']:
                    continue
                source = Path(mount['Source']).resolve()
                if name == '/happy-local-gateway-1' and source == LIVE and mount['Destination'] == '/srv/happy':
                    continue
                require(not any(source.is_relative_to(p) or Path(p).is_relative_to(source)
                                for p in paths), 'Docker 引用')
    scan = subprocess.run(['lsof', '-nP', '-Fn'], capture_output=True, timeout=60, check=True)
    # Unreadable Docker overlay namespaces are outside these user paths.
    warnings = re.sub(rb"lsof: WARNING: can't stat\(\) (?:overlay file system /var/lib/docker/overlay2/[^\n]+|nsfs file system /run/docker/netns/[^\n]+)\n +Output information may be incomplete\.\n", b'', scan.stderr)
    require(not warnings, '打开文件检查不完整')
    ps_out = subprocess.check_output(['ps', '-eo', 'args='])
    require(not any(_lsof_mentions(scan.stdout, p) or _path_mentioned(ps_out, p) for p in paths), '运行中或有打开文件')
    if TESTLOOP.exists():
        for d in TESTLOOP.iterdir():
            if not d.is_dir() or d.is_symlink() or (d / 'retired.json').exists():
                continue
            for name in d.iterdir():
                if name.is_file() and not name.is_symlink() and re.fullmatch(r'(?:receipt|(?:web|host)-retry(?:-\d+)?)\.json', name.name):
                    raw = name.read_bytes()
                    require(not any(_path_mentioned(raw, p) for p in paths), 'TestLoop 回执引用')
    task_refs(paths)


def task_refs(paths):
    probe = """import {openTaskProbe} from './scripts/dot-retirement.mjs';
        const refs=(await openTaskProbe(process.env.HOME))();
        const paths=JSON.parse((await import('node:fs')).readFileSync(0));
        if(paths.some(p=>refs.includes(p))) process.exit(2);
    """
    r = subprocess.run(['node', '--input-type=module', '-e', probe], cwd=HOME / '.local/share/testloop-lifecycle/current', input=json.dumps(paths),
                       text=True, capture_output=True, timeout=45)
    require(r.returncode == 0, '任务或会话引用' if r.returncode == 2 else '任务引用检查不可用')


def stamp(s, allow_hardlinks=False):
    if allow_hardlinks:
        return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns)
    return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_ctime_ns, s.st_nlink)


def _symlink_within(p, root, allow_broken=False):
    if not p.is_symlink():
        return False
    try:
        return p.resolve(strict=True).is_relative_to(root)
    except FileNotFoundError:
        if not allow_broken:
            return False
        raw = os.readlink(p)
        literal = Path(os.path.normpath(os.path.join(str(p.parent), raw)))
        return literal.is_relative_to(root)


def snapshot(path, links=False, allow_hardlinks=False, allow_broken_internal_links=False, allow_git=False):
    """Allocated blocks, rejecting shared files (unless allow_hardlinks for verified releases), links outside, junctions and special files."""
    dev = identity(path)[0]
    records, size = {}, 0
    inodes = {}
    def visit(p):
        nonlocal size
        s = p.lstat()
        require(s.st_dev == dev and s.st_uid == os.getuid() and (allow_git or p.name != '.git'), '跨设备、Git 或归属未知')
        if stat.S_ISDIR(s.st_mode):
            for child in p.iterdir():
                visit(child)
        else:
            require((allow_hardlinks or s.st_nlink == 1) and (stat.S_ISREG(s.st_mode) or
                    (links and _symlink_within(p, path, allow_broken_internal_links))), '共享文件或越界链接')
        records[str(p.relative_to(path))] = stamp(s, allow_hardlinks)
        if stat.S_ISDIR(s.st_mode) or s.st_nlink == 1:
            size += s.st_blocks * 512
        elif allow_hardlinks:
            key = (s.st_dev, s.st_ino)
            prev = inodes.get(key)
            inodes[key] = (s.st_nlink, s.st_blocks * 512, (prev[2] if prev else 0) + 1)
    visit(path)
    return records, size, inodes


def erase(path, records, allow_hardlinks=False):
    """Only unlink known entries relative to pinned parent descriptors. Never follow a link."""
    def remove(fd, name, rel):
        s = os.stat(name, dir_fd=fd, follow_symlinks=False)
        require(stamp(s, allow_hardlinks) == records[rel], '计划过时 ' + str(path))
        n = s.st_blocks * 512 if (stat.S_ISDIR(s.st_mode) or s.st_nlink == 1) else 0
        if stat.S_ISDIR(s.st_mode):
            child = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            try:
                require(os.path.samestat(s, os.fstat(child)), '目录变化')
                for f in os.listdir(child):
                    n += remove(child, f, str(Path(rel) / f))
            finally:
                os.close(child)
            require(os.path.samestat(s, os.stat(name, dir_fd=fd, follow_symlinks=False)), '目录替换')
            os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)
        return n
    parent = os.open(path.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        require(Path('/proc/self/fd', str(parent)).resolve(strict=True) == path.parent, '父目录替换')
        return remove(parent, path.name, '.')
    finally:
        os.close(parent)


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _job_flags(spec):
    if len(spec) == 5:
        return spec
    if len(spec) == 4:
        return spec[0], spec[1], spec[2], spec[3], False
    if len(spec) == 3:
        return spec[0], spec[1], spec[2], False, False
    return spec[0], spec[1], False, False, False


def _shared_reclaimable(snapshots):
    totals = {}
    for _, _, inodes in snapshots.values():
        for key, (nlink, blks, cnt) in inodes.items():
            prev = totals.get(key)
            totals[key] = (nlink, blks, (prev[2] if prev else 0) + cnt)
    return sum(blks for nlink, blks, cnt in totals.values() if cnt >= nlink)


def collect(plan, approval=None, automatic=False, return_details=False):
    """plan returns a map of absolute paths to (proof, allow internal links[, allow hardlinks[, allow broken internal links]]). Caller holds locks."""
    jobs = plan()
    if not jobs:
        emit(estimatedBytes=0, retained='没有通过全部检查的候选')
        return {'removedBytes': 0, 'estimatedBytes': 0, 'paths': [], 'plan': None} if return_details else 0
    idle(jobs)
    snapshots = {}
    for p, spec in jobs.items():
        _, links, hardlinks, broken_links, allow_git = _job_flags(spec)
        snapshots[p] = snapshot(p, links, hardlinks, broken_links, allow_git)
    token = fingerprint([(str(p), jobs[p], snapshots[p][0], snapshots[p][1]) for p in sorted(jobs)])
    estimated = sum(size for _, size, _ in snapshots.values()) + _shared_reclaimable(snapshots)
    for p, (_, size, _) in snapshots.items():
        emit(path=str(p), estimatedBytes=size, reason='已核验可回收')
    emit(plan=token, estimatedTotalBytes=estimated)
    if not automatic and not approval:
        return {'removedBytes': 0, 'estimatedBytes': estimated, 'paths': [str(p) for p in sorted(snapshots)], 'plan': token} if return_details else 0
    require(automatic or approval == token, '计划过时')
    require(plan() == jobs, '回执、版本或引用变化')
    for p, spec in jobs.items():
        _, links, hardlinks, broken_links, allow_git = _job_flags(spec)
        require(snapshot(p, links, hardlinks, broken_links, allow_git)[:2] == snapshots[p][:2], '路径身份或内容变化')
    idle(jobs)
    start, removed = free(), 0
    removed_paths = []
    try:
        for p, (records, _, _) in snapshots.items():
            _, _, hardlinks, _, _ = _job_flags(jobs[p])
            removed += erase(p, records, hardlinks)
            removed_paths.append(str(p))
    finally:
        emit(removedAllocatedBytes=removed, freeDeltaBytes=free()-start, freeBytes=free())
    if return_details:
        return {'removedBytes': removed, 'estimatedBytes': estimated, 'paths': removed_paths, 'plan': token}
    return removed


def _pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _quick_release_lock_busy():
    qlock = STATE.parent / 'dot-quick-releases/quick-release.lock'
    if not qlock.is_file() or qlock.is_symlink():
        return False
    fd = os.open(qlock, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    finally:
        os.close(fd)


def _live_8989_commit():
    try:
        import preview
        st = preview.state()
        wd = st.get('WorkingDirectory', '')
        m = re.fullmatch(re.escape(str(FIXED)) + r'/([a-f0-9]{40})/packages/happy-app', wd)
        return m.group(1) if m else None
    except Exception:
        return None


def _is_8989_live_dev():
    """Return True iff happy-dev-8989.service is actively serving the local repo in live-dev mode."""
    try:
        import preview
        from artifacts import ROOT
        st = preview.state()
        expected_wd = (ROOT / 'packages/happy-app').resolve(strict=True)
        if st.get('ActiveState') != 'active':
            return False
        if st.get('WorkingDirectory', '') != str(expected_wd):
            return False
        if 'scripts/release/launch-8989.py' not in st.get('ExecStart', ''):
            return False
        pid = st.get('MainPID', '')
        if not pid.isdigit() or int(pid) <= 0:
            return False
        proc = Path('/proc', pid)
        if proc.stat().st_uid != os.getuid():
            return False
        return (proc / 'cwd').resolve(strict=True) == expected_wd
    except Exception:
        return False


def _referenced_8989_commits():
    refs = set()
    try:
        import preview
        if preview.OVERLAYS.is_dir():
            for conf in preview.OVERLAYS.glob('*.conf'):
                if conf.is_file() and not conf.is_symlink():
                    refs.update(re.findall(r'/releases/([a-f0-9]{40})/', conf.read_text(errors='ignore')))
    except Exception:
        pass
    target_dir = STATE / '8989'
    if target_dir.is_dir():
        for f in target_dir.iterdir():
            if not f.is_file() or f.is_symlink():
                continue
            if f.name.endswith('.json') or f.name.endswith('.pending'):
                try:
                    data = read(f)
                    if isinstance(data, dict):
                        for key in ('old', 'restored', 'sourceSHA'):
                            val = data.get(key)
                            if isinstance(val, str) and re.fullmatch(r'[a-f0-9]{40}', val):
                                refs.add(val)
                except Exception:
                    pass
    return refs


def failed_builds(targets, now=None, record_interrupted=False, only=None, quick_locked=False):
    """Release terminal failed exports; interrupted or ambiguous builds retain their grace."""
    now = time.time() if now is None else now
    retention = failed_retention_seconds()
    jobs = {}
    skipped = []
    live_8989 = None
    live_dev_8989 = None
    refs_8989 = None
    for target in targets:
        builds = STATE / target / 'builds'
        if not builds.exists() or builds.is_symlink() or not builds.is_dir():
            continue
        identity(builds)
        excess_8989_names = set()
        if target == '8989':
            # Rank all recent (<24h) unreferenced unpublished 8989 builds before applying `only`,
            # so single-build re-verification inside collect() reaches the identical cap decision.
            keep_8989 = unpublished_8989_keep_count()
            ranked_8989 = []
            for cand in sorted(builds.iterdir()):
                if cand.is_symlink() or not cand.is_dir():
                    continue
                if os.path.lexists(cand / '.keep') or (cand / 'published.json').exists() or (cand / 'accepted.json').exists():
                    continue
                cand_art = cand / 'artifact'
                cand_status = cand / 'build-status.json'
                if not os.path.lexists(cand_art) or not cand_status.is_file() or cand_status.is_symlink():
                    continue
                try:
                    import retention as policy
                    if os.path.lexists(policy.receipt('8989', cand.name)) or list((STATE / '8989').glob(cand.name + '.*pending')):
                        continue
                    private(cand)
                    identity(cand_status)
                    crec = read(cand_status)
                    cstate = crec.get('state')
                    if cstate == 'built' and crec.get('target') == '8989' and crec.get('request') == cand.name and isinstance(crec.get('finishedAt'), (int, float)):
                        ts = max(float(crec['finishedAt']), cand_status.stat().st_mtime)
                        if now - ts < retention:
                            ranked_8989.append((ts, cand.name))
                except Exception:
                    continue
            if len(ranked_8989) > keep_8989:
                ranked_8989.sort(reverse=True)
                excess_8989_names = {name for _, name in ranked_8989[keep_8989:]}
        for d in sorted(builds.iterdir()):
            if d.is_symlink() or not d.is_dir():
                continue
            if only and not only.is_relative_to(d):
                continue
            if re.fullmatch('happy-build-[a-z0-9_]{8}', d.name):
                try:
                    src = d / 'src'
                    nm = src / 'node_modules'
                    children = {c.name for c in d.iterdir()}
                    require(children == {'src'} and src.is_dir() and (src / '.git').is_dir()
                            and not os.path.lexists(d / '.keep'), '临时检出结构不符或标记保留')
                    latest_mtime = max(d.lstat().st_mtime, src.lstat().st_mtime)
                    require(now - latest_mtime >= retention, '临时检出未满 24 小时')
                    private(d)
                    identity(src)
                    identity(src / '.git')
                    from main import git, ROOT
                    rev = git('rev-parse', 'HEAD', cwd=src)
                    require(git('remote', 'get-url', 'origin', cwd=src) in
                            (str(ROOT), str(HOME / '.local/share/happy-release-source')) and
                            not git('status', '--porcelain=v1', '-uall', cwd=src), '临时构建来源或工作区状态不符')
                    if nm.exists():
                        require(not git('ls-files', 'node_modules', cwd=src), '临时构建跟踪了 node_modules')
                    git('merge-base', '--is-ancestor', rev, 'fork/main')
                    idle([d])
                    jobs[d] = (fingerprint([identity(d), identity(src), rev, 'happy-build-temp-clone']), True, True, True, True)
                except Exception as exc:
                    skipped.append(dict(target=target, path=str(d), reason=str(exc)))
                continue
            if os.path.lexists(d / '.keep'):
                skipped.append({'target': target, 'path': str(d), 'reason': '已标记 .keep 保留'})
                continue
            if (d / 'published.json').exists() or (d / 'accepted.json').exists():
                continue
            artifact = d / 'artifact'
            if not os.path.lexists(artifact):
                continue
            status_file = d / 'build-status.json'
            # First-generation OTA exports sometimes lack build-status. An
            # interrupted upload can only expire after a matching retry.
            pending = d.parent.parent / (d.name + '.publish.pending')
            if target.endswith('-ota') and (not status_file.exists() or pending.exists()):
                try:
                    import retention as policy
                    require(not os.path.lexists(policy.receipt(target,d.name)) and
                            now - max(artifact.stat().st_mtime, d.stat().st_mtime) >= retention,
                            'OTA 未过期或已交付')
                    seal = sha(d/'release.json')
                    meta = policy.sealed_build(d,target,seal)
                    if pending.exists():
                        identity(pending)
                        before = read(pending)
                        require(before['seal'] == seal and now - pending.stat().st_mtime >= retention,
                                'OTA 切换未确认')
                        retry = [read(x) for x in pending.parent.glob(d.name+'-r*.json')
                                 if x.is_file() and not x.is_symlink()]
                        require(any(x.get('before') == before['before'] and
                                    x.get('after',{}).get('gitCommitHash') == meta['sourceSHA'] and
                                    x['after']['group'] != before['before']['group'] for x in retry),
                                'OTA 缺少相同基线及提交的重试回执')
                    require(identity(artifact) == meta['artifactIdentity'] and
                            inventory(artifact) == read(d/'manifest.json'), 'OTA 清单变化')
                    jobs[artifact] = (fingerprint([seal, identity(artifact)]),False,False)
                except Exception as exc:
                    skipped.append(dict(target=target,path=str(d),reason=str(exc)))
                continue
            if not status_file.is_file() or status_file.is_symlink():
                # Legacy quick-8989-* unpublished failed/aborted builds created prior to build-status.json tracking.
                if target == '8989' and re.fullmatch(r'quick-8989-[a-f0-9]{12}', d.name):
                    try:
                        private(d)
                        if (STATE / '8989' / (d.name + '.json')).exists() or (STATE / '8989' / (d.name + '.pending')).exists():
                            skipped.append({'target': target, 'path': str(d), 'reason': '存在 8989 发布回执或切换记录，保留待核对'})
                            continue
                        if not quick_locked and _quick_release_lock_busy():
                            skipped.append({'target': target, 'path': str(d), 'reason': 'dot-quick-release 运行中，保留候选'})
                            continue
                        latest_mtime = max([d.lstat().st_mtime, artifact.lstat().st_mtime] + [c.lstat().st_mtime for c in d.iterdir()])
                        if now - latest_mtime < retention:
                            remain_h = round((retention - (now - latest_mtime)) / 3600.0, 2)
                            skipped.append({'target': target, 'path': str(d), 'reason': f'未发布 quick-8989 失败残留未满 24 小时（剩余约 {remain_h}h）'})
                            continue
                        rel_file = d / 'release.json'
                        require(rel_file.is_file() and not rel_file.is_symlink(), '旧构建缺少来源记录')
                        meta = read(rel_file)
                        sha_val = meta.get('sourceSHA') if isinstance(meta, dict) else None
                        if meta.get('target') != target or not isinstance(sha_val, str) or not re.fullmatch(r'[a-f0-9]{40}', sha_val) or not d.name.endswith(sha_val[:12]):
                            skipped.append({'target': target, 'path': str(d), 'reason': 'release.json 缺少有效 sourceSHA，保留待核对'})
                            continue
                        if live_dev_8989 is None:
                            live_dev_8989 = _is_8989_live_dev()
                        if live_8989 is None:
                            live_8989 = _live_8989_commit()
                        if refs_8989 is None:
                            refs_8989 = _referenced_8989_commits()
                        from main import git
                        if live_dev_8989:
                            git('merge-base', '--is-ancestor', sha_val, 'fork/main')
                        else:
                            if not live_8989 or sha_val == live_8989 or sha_val in refs_8989:
                                skipped.append({'target': target, 'path': str(d), 'reason': 'quick-8989 提交仍被引用或线上基线未知，保留待核对'})
                                continue
                            git('merge-base', '--is-ancestor', sha_val, live_8989)
                        proof = fingerprint([d.name, identity(d), identity(artifact), 'legacy-quick-8989'])
                        jobs[artifact] = (proof, True, True, True)
                        continue
                    except Exception as exc:
                        skipped.append({'target': target, 'path': str(d), 'reason': f'未发布 quick-8989 核验未通过：{exc}'})
                        continue
                skipped.append({'target': target, 'path': str(d), 'reason': '未发布且缺少 build-status.json，保留待核对'})
                continue
            try:
                private(d)
                identity(status_file)
                rec = read(status_file)
            except Exception as exc:
                skipped.append({'target': target, 'path': str(d), 'reason': str(exc)})
                continue
            import retention as policy
            if target == 'web' and os.path.lexists(TESTLOOP/d.name/'retired.json'):
                # Only redundant() may reconcile this export under the Web switch lock.
                continue
            if os.path.lexists(policy.receipt(target, d.name)) or list((STATE/target).glob(d.name+'.*pending')):
                skipped.append(dict(target=target, path=str(d), reason='存在交付或切换记录'))
                continue
            state = rec.get('state')
            if state == 'building':
                if _pid_alive(rec.get('pid')):
                    skipped.append({'target': target, 'path': str(d), 'reason': '构建进程运行中'})
                    continue
                failed_at = rec.get('failedAt')
                if not isinstance(failed_at, (int, float)):
                    if record_interrupted:
                        record_build_status(d, state='failed', failedAt=now, error='interrupted_process_exited')
                    skipped.append({'target': target, 'path': str(d), 'reason': '中断构建首次发现，开始 24 小时保留期'})
                    continue
                state = 'failed'
            if state == 'built':
                try:
                    import retention as policy
                    age_ok = (rec.get('target') == target and rec.get('request') == d.name and
                              isinstance(rec.get('finishedAt'), (int, float)) and
                              now - max(rec['finishedAt'], status_file.stat().st_mtime) >= retention)
                    capped_8989 = (target == '8989' and d.name in excess_8989_names and
                                   rec.get('target') == '8989' and rec.get('request') == d.name)
                    require(age_ok or capped_8989, '未发布构建保留期或记录不全')
                    if capped_8989:
                        if not quick_locked and _quick_release_lock_busy():
                            raise ValueError('dot-quick-release 运行中，保留候选')
                        if live_8989 is None:
                            live_8989 = _live_8989_commit()
                        if refs_8989 is None:
                            refs_8989 = _referenced_8989_commits()
                        src_sha = rec.get('sourceSHA')
                        require(isinstance(src_sha, str) and re.fullmatch(r'[a-f0-9]{40}', src_sha)
                                and src_sha != live_8989 and src_sha not in refs_8989,
                                '8989 构建提交仍被引用，保留候选')
                    request = TESTLOOP/d.name
                    if os.path.lexists(request):
                        private(request)
                        stage = request/'web-artifact'
                        require(target == 'web' and {f.name for f in request.iterdir()} == {'web-stage.json','web-artifact'}
                                and read(request/'web-stage.json')['id'] == d.name
                                and {f.name for f in private(stage).iterdir()} <= {'manifest.json','release.json','source-sha'},
                                '交付或切换记录仍在')
                    require(not os.path.lexists(DOWNLOADS/target/d.name), '交付目录仍在')
                    meta = policy.sealed_build(d, target, rec['seal'])
                    require(meta['sourceSHA'] == rec['sourceSHA'] and identity(artifact) == meta['artifactIdentity']
                            and artifact_matches(artifact, target, d/'manifest.json'), '未发布构建已变化')
                    jobs[artifact] = (sha(status_file), target == '8989', target == '8989')
                except Exception as exc:
                    skipped.append(dict(target=target, path=str(d), reason=str(exc)))
                continue
            if state != 'failed':
                skipped.append({'target': target, 'path': str(d), 'reason': '已构建待发布或待验收，保留候选'})
                continue
            failed_at = rec.get('failedAt')
            if not isinstance(failed_at, (int, float)):
                skipped.append({'target': target, 'path': str(d), 'reason': '失败记录缺少 failedAt 时间戳'})
                continue
            if (_pid_alive(rec.get('pid')) or os.path.lexists(DOWNLOADS/target/d.name)
                    or os.path.lexists(TESTLOOP/d.name)):
                skipped.append(dict(target=target, path=str(d), reason='失败构建仍有进程或交付引用'))
                continue
            terminal = (rec.get('state') == 'failed' and rec.get('error') != 'interrupted_process_exited'
                        and rec.get('target') == target and rec.get('request') == d.name
                        and re.fullmatch('[0-9a-f]{40}', str(rec.get('sourceSHA')))
                        and isinstance(rec.get('pid'), int) and rec['pid'] > 0)
            wait = failed_retention_seconds(terminal=True) if terminal else retention
            if not 0 < failed_at <= now - wait:
                skipped.append(dict(target=target, path=str(d), reason='失败时间异常或仍在保留期内'))
                continue
            if target == '8989':
                if not quick_locked and _quick_release_lock_busy():
                    skipped.append({'target': target, 'path': str(d), 'reason': 'dot-quick-release 运行中，保留候选'})
                    continue
                if live_8989 is None:
                    live_8989 = _live_8989_commit()
                if refs_8989 is None:
                    refs_8989 = _referenced_8989_commits()
                src_sha = rec.get('sourceSHA')
                if src_sha and (src_sha == live_8989 or src_sha in refs_8989):
                    skipped.append({'target': target, 'path': str(d), 'reason': '8989 构建提交仍被引用，保留候选'})
                    continue
            jobs[artifact] = (sha(status_file), target == '8989', target == '8989', target == '8989')
    return jobs, skipped


def start_test(path):
    require(path.parent in E2E and path.name.startswith('happy-test-'), '仅支持专用 happy-test-* 测试目录')
    path.parent.mkdir(mode=0o700, exist_ok=True)
    identity(path.parent)
    path.mkdir(mode=0o700)  # Exclusive creation. Never enrol a historical run.
    runtime = path / 'runtime'
    runtime.mkdir(mode=0o700)
    write(path / '.runtime-start.json', dict(run=identity(path), runtime=identity(runtime), path=str(path)))
    emit(runtime=str(runtime), evidence=str(path))


def test_runtime(path):
    require(path.parent in E2E and path.name.startswith('happy-test-'), '非专用测试目录')
    private(path)
    runtime = private(path / 'runtime')
    start = path / '.runtime-start.json'
    identity(start)
    require(read(start) == dict(run=identity(path), runtime=identity(runtime), path=str(path)), '测试登记变化')
    records, _, _ = snapshot(runtime)
    files = inventory(runtime)
    # Restrict disposable output even if the caller accidentally writes evidence here.
    allowed = re.compile(r'[\w-]+\.(?:cache|tmp|tsbuildinfo|bundle)|'
                         r'node-compile-cache/[\w.-]+/[a-f0-9]{8,64}|'
                         r'pglite/(?:PG_VERSION|pg_hba\.conf|pg_ident\.conf|postgresql(?:\.auto)?\.conf|postmaster\.pid|'
                         r'pg_logical/replorigin_checkpoint|pg_multixact/(?:members|offsets)/[0-9A-F]+|'
                         r'(?:base/\d+|global|pg_wal|pg_xact|pg_subtrans)/'
                         r'(?:[0-9A-F]+(?:_fsm|_vm|_init)?|pg_control|pg_filenode\.map|pg_internal\.init|PG_VERSION))')
    require(all(allowed.fullmatch(f['path']) and not re.search('report|evidence|receipt|secret|auth', f['path'], re.I)
                for f in files), '含未知文件或验收证据')
    return fingerprint([sha(start), records, files])


def finish(path):
    proof = test_runtime(path)
    write(path / '.runtime-finish.json', dict(proof=proof, ended=time.time()))


def tests(skipped=None):
    jobs = {}
    for parent in E2E:
        if not parent.exists():
            continue
        identity(parent)
        unowned = unfinished = protected = 0
        for path in sorted(parent.iterdir()):
            if (not path.name.startswith('happy-test-') or path.is_symlink() or not path.is_dir()
                    or not (path / '.runtime-start.json').is_file()):
                unowned += 1
                continue
            marker = path / '.runtime-finish.json'
            runtime = path / 'runtime'
            if any(os.path.lexists(d / '.keep') for d in (parent, path, runtime)):
                emit(path=str(path), retained='主动保留')
                continue
            if not marker.exists():
                unfinished += 1
                emit(path=str(path), retained='未确认结束')
                continue
            if not os.path.lexists(runtime):
                # Report and receipts survive collection.
                continue
            try:
                private(path)
                identity(marker)
                require(marker.is_file() and marker.stat().st_nlink == 1, '结束凭据变化')
                rec = read(marker)
                if max(marker.stat().st_mtime, rec['ended']) + 7 * DAY > time.time():
                    protected += 1
                    emit(path=str(path), retained='临时产物保留期 7 天')
                    continue
                require(test_runtime(path) == rec['proof'], '测试目录变化，计划过时')
                jobs[runtime] = (sha(marker), False)
            except (ValueError, OSError, KeyError, TypeError) as exc:
                if skipped is None:
                    raise
                skipped.append(dict(category='e2e', path=str(path), reason=str(exc)))
        if unowned:
            emit(path=str(parent), retained='非专用临时测试目录', count=unowned)
        if skipped is not None:
            for count, reason in ((unowned, '未登记为可丢弃的验收产物'), (unfinished, '缺少测试结束凭据'),
                                  (protected, '临时产物保留期 7 天')):
                if count:
                    skipped.append(dict(category='e2e', path=str(parent), count=count, reason=reason))
    return jobs


def containers(approval):
    label = 'com.prophetw.happy.disposable'
    def selection():
        ids = output('docker', 'ps', '-aq', '--no-trunc', '--filter', 'label=' + label + '=e2e-v1').split()
        result = {}
        for cid in sorted(ids):
            require(re.fullmatch('[a-f0-9]{64}', cid), '容器 ID 不完整')
            item, = json.loads(output('docker', 'inspect', '--type', 'container', '--size', cid))
            state = item['State']
            if (item['Id'] != cid or not re.fullmatch('/happy-test-[a-z0-9-]+', item['Name']) or
                    item['Config']['Labels'].get(label) != 'e2e-v1' or item['Mounts'] or
                    item['HostConfig']['RestartPolicy']['Name'] not in ('no', '') or
                    state['Status'] != 'exited' or state['Running'] or state['ExitCode'] != 0 or
                    datetime.fromisoformat(state['FinishedAt'].replace('Z', '+00:00')[:19] + '+00:00').timestamp()
                    + 7 * DAY > time.time()):
                emit(container=cid, retained='运行、失败、带挂载或未满 7 天')
                continue
            result[cid] = [state['FinishedAt'], item['SizeRw'], item['Name']]
        if result:
            task_refs([name for cid, values in result.items() for name in (cid, cid[:12], values[2][1:])])
        return result
    chosen = selection()
    emit(containers=chosen, estimatedWritableBytes=sum(v[1] for v in chosen.values()), plan=fingerprint(chosen))
    if approval:
        require(approval == fingerprint(chosen) and chosen == selection(), '容器计划过时')
        for cid in chosen:
            require(selection().get(cid) == chosen[cid], '容器已变化')
            subprocess.run(['docker', 'rm', cid], check=True)
            emit(removedContainer=cid, removedBytes=None, reason='Docker 无独立实测层回收值')
