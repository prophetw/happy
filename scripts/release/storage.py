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
from main import inventory, write

STATE = HOME / '.local/state/happy-release'
TESTLOOP = STATE.parent / 'testloop-dot-releases'
LIVE = HOME / 'code/happy-local/web'
DOWNLOADS = HOME / '.local/share/happy-releases'
FIXED = HOME / '.local/share/happy-dev-8989/releases'
E2E = [HOME / 'code' / repo / '.e2e-artifacts' for repo in ('happy', 'testLoop')]
DAY = 86400


def emit(**values):
    print(json.dumps(values, ensure_ascii=False), flush=True)


def free():
    return shutil.disk_usage(HOME).free


def identity(path):
    s = path.lstat()
    require(path.resolve(strict=True) == path and s.st_uid == os.getuid(), '路径或所有者变化 ' + str(path))
    return [s.st_dev, s.st_ino]


def private(path):
    identity(path)
    require(path.is_dir() and not path.stat().st_mode & 0o077, '需要私有目录 ' + str(path))
    return path


@contextmanager
def locked(paths, create=False):
    with ExitStack() as stack:
        for path in paths:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | (os.O_CREAT if create else 0), 0o600)
            stack.callback(os.close, fd)
            s = os.fstat(fd)
            require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and
                    identity(path) == [s.st_dev, s.st_ino], '锁文件不安全')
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
    emit(scope='上述路径按 inode 去重，未含 Docker 层', allocatedBytes=sum(sizes.values()), freeBytes=free())


def idle(paths):
    """Recheck live references. Report only a boolean for private task data."""
    require(sys.platform == 'linux', '当前平台缺少 Linux 挂载和任务检查，保留候选')
    paths = [str(p) for p in paths]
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
    refs = scan.stdout + subprocess.check_output(['ps', '-eo', 'args='])
    require(not any(os.fsencode(p) in refs for p in paths), '运行中或有打开文件')
    if TESTLOOP.exists():
        for d in TESTLOOP.iterdir():
            if d.is_dir() and (d / 'receipt.json').exists():
                raw = (d / 'receipt.json').read_text()
                require(not any(p in raw for p in paths), 'TestLoop 回执引用')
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


def stamp(s):
    return (s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_ctime_ns, s.st_nlink)


def snapshot(path, links=False):
    """Allocated blocks, rejecting shared files, links outside, junctions and special files."""
    dev = identity(path)[0]
    records, size = {}, 0
    def visit(p):
        nonlocal size
        s = p.lstat()
        require(s.st_dev == dev and s.st_uid == os.getuid() and p.name != '.git', '跨设备、Git 或归属未知')
        if stat.S_ISDIR(s.st_mode):
            for child in p.iterdir():
                visit(child)
        else:
            require(s.st_nlink == 1 and (stat.S_ISREG(s.st_mode) or
                    (links and p.is_symlink() and p.resolve(strict=True).is_relative_to(path))), '共享文件或越界链接')
        records[str(p.relative_to(path))] = stamp(s)
        size += s.st_blocks * 512
    visit(path)
    return records, size


def erase(path, records):
    """Only unlink known entries relative to pinned parent descriptors. Never follow a link."""
    def remove(fd, name, rel):
        s = os.stat(name, dir_fd=fd, follow_symlinks=False)
        require(stamp(s) == records[rel], '计划过时 ' + str(path))
        n = s.st_blocks * 512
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


def collect(plan, approval=None, automatic=False):
    """plan returns a map of absolute paths to (proof, allow internal links). Caller holds locks."""
    jobs = plan()
    if not jobs:
        emit(estimatedBytes=0, retained='没有通过全部检查的候选')
        return 0
    idle(jobs)
    snapshots = {p: snapshot(p, links) for p, (_, links) in jobs.items()}
    token = fingerprint([(str(p), jobs[p], snapshots[p]) for p in sorted(jobs)])
    for p, (_, size) in snapshots.items():
        emit(path=str(p), estimatedBytes=size, reason='已核验可回收')
    emit(plan=token, estimatedTotalBytes=sum(n for _, n in snapshots.values()))
    if not automatic and not approval:
        return 0
    require(automatic or approval == token, '计划过时')
    require(plan() == jobs, '回执、版本或引用变化')
    for p, (_, links) in jobs.items():
        require(snapshot(p, links) == snapshots[p], '路径身份或内容变化')
    idle(jobs)
    start, removed = free(), 0
    try:
        for p, (records, _) in snapshots.items():
            removed += erase(p, records)
    finally:
        emit(removedAllocatedBytes=removed, freeDeltaBytes=free()-start, freeBytes=free())
    return removed


def finish(path):
    require(path.parent in E2E and path.name.startswith('happy-test-'), '仅支持专用 happy-test-* 测试目录')
    private(path)
    snapshot(path)
    files = inventory(path)
    require(all(re.fullmatch(r'[\w./-]+\.(png|jpe?g|webm|log|txt|json|zip|har)', f['path'])
                and not re.search(r'(credentials|secret|auth|accept|evidence|receipt|manifest|storageState)', f['path'], re.I)
                for f in files), '含非临时产物')
    write(path / '.discard.json', dict(owner=identity(path), ended=time.time(), files=fingerprint(files)))


def tests():
    jobs = {}
    for parent in E2E:
        if not parent.exists():
            continue
        identity(parent)
        unowned = 0
        for path in sorted(parent.iterdir()):
            if not path.name.startswith('happy-test-') or not path.is_dir() or path.is_symlink():
                unowned += 1
                continue
            marker = path / '.discard.json'
            if not marker.exists():
                emit(path=str(path), retained='未结束或未登记')
                continue
            private(path)
            identity(marker)
            rec = read(marker)
            if max(marker.stat().st_mtime, rec['ended']) + 30 * DAY > time.time():
                emit(path=str(path), retained='测试保留期 30 天')
                continue
            files = [f for f in inventory(path) if f['path'] != marker.name]
            require(identity(path) == rec['owner'] and fingerprint(files) == rec['files'], '测试目录变化')
            jobs[path] = (sha(marker), False)
        if unowned:
            emit(path=str(parent), retained='非专用临时测试目录', count=unowned)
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
