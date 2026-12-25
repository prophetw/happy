"""Socket-activated system boundary. No imports, paths or commands from a checkout."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys
import tempfile

CONFIG_FILE = Path('/usr/local/lib/happy-worker-maintenance/config.json')
UNIT = 'happy-automation-worker.service'
DIRECTORY = Path('/etc/systemd/system') / (UNIT + '.d')
LOCK = '/var/lib/happy-automation-maintenance/.worker-release.lock'

UNIT_RE = re.compile(r'^[A-Za-z0-9@._-]+\.service$')
USER_RE = re.compile(r'^[a-z_][a-z0-9_-]{0,31}$')
GROUP_RE = re.compile(r'^(?:[a-z_][a-z0-9_-]{0,31})?$')
SAFE_ABS_PATH_RE = re.compile(r'^/[A-Za-z0-9._@+/:=-]+$')
SAFE_REL_MJS_RE = re.compile(r'^[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)*\.mjs$')


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def _check_safe_abs_path(value, code='INVALID_CONFIG'):
    require(isinstance(value, str) and SAFE_ABS_PATH_RE.fullmatch(value)
            and not value.endswith('/') and '..' not in Path(value).parts, code)
    return value


def validate_config(cfg, *, check_passwd=True):
    require(isinstance(cfg, dict) and cfg.get('schemaVersion') == 1, 'INVALID_CONFIG')
    unit = cfg.get('unit')
    user = cfg.get('user')
    group = cfg.get('group', '')
    uid = cfg.get('uid')
    gid = cfg.get('gid')
    require(isinstance(unit, str) and UNIT_RE.fullmatch(unit), 'INVALID_CONFIG')
    require(isinstance(user, str) and USER_RE.fullmatch(user), 'INVALID_CONFIG')
    require(isinstance(group, str) and GROUP_RE.fullmatch(group), 'INVALID_CONFIG')
    require(type(uid) is int and uid > 0 and type(gid) is int and gid >= 0, 'INVALID_CONFIG')
    if check_passwd:
        entry = pwd.getpwuid(uid)
        require(entry.pw_name == user and entry.pw_gid == gid, 'CONFIG_ACCOUNT_MISMATCH')
    home = _check_safe_abs_path(cfg.get('home'))
    require(cfg.get('killMode') == 'process', 'INVALID_CONFIG')
    require(cfg.get('noNewPrivileges') == 'yes', 'INVALID_CONFIG')
    require(cfg.get('sendSIGKILL') in ('yes', 'no'), 'INVALID_CONFIG')
    dropin_dir = _check_safe_abs_path(cfg.get('dropinDir'))
    require(dropin_dir == str(Path('/etc/systemd/system') / (unit + '.d')), 'INVALID_CONFIG')
    worker_config = _check_safe_abs_path(cfg.get('workerConfig'))
    worker_entry = cfg.get('workerEntry')
    require(isinstance(worker_entry, str) and SAFE_REL_MJS_RE.fullmatch(worker_entry)
            and '..' not in Path(worker_entry).parts, 'INVALID_CONFIG')
    node_executable = _check_safe_abs_path(cfg.get('nodeExecutable'))
    release_root = _check_safe_abs_path(cfg.get('releaseRoot'))
    locks = cfg.get('locks')
    require(isinstance(locks, list) and len(locks) >= 1 and isinstance(locks[0], dict), 'INVALID_CONFIG')
    lock_path = _check_safe_abs_path(locks[0].get('path'))
    require(locks[0].get('expectedUid') == 0, 'INVALID_CONFIG')
    return {
        'schemaVersion': 1,
        'unit': unit,
        'user': user,
        'group': group,
        'uid': uid,
        'gid': gid,
        'home': home,
        'killMode': 'process',
        'noNewPrivileges': 'yes',
        'sendSIGKILL': cfg['sendSIGKILL'],
        'dropinDir': dropin_dir,
        'workerConfig': worker_config,
        'workerEntry': worker_entry,
        'nodeExecutable': node_executable,
        'releaseRoot': release_root,
        'lock': lock_path,
    }


def load_config(path=None):
    cfg_path = Path(path) if path is not None else CONFIG_FILE
    require(cfg_path.is_file() or cfg_path.is_symlink(), 'MISSING_MAINTENANCE_CONFIG')
    parent = cfg_path.parent
    require(parent.resolve(strict=True) == parent, 'UNSAFE_CONFIG_DIR')
    pinfo = parent.lstat()
    require(stat.S_ISDIR(pinfo.st_mode) and pinfo.st_uid == 0 and not pinfo.st_mode & 0o022, 'UNSAFE_CONFIG_DIR')
    info = cfg_path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and not info.st_mode & 0o022 and cfg_path.resolve(strict=True) == cfg_path, 'UNSAFE_CONFIG_FILE')
    return validate_config(json.loads(cfg_path.read_text()))


def render(name, release, commit, cfg=None):
    require(cfg is not None, 'MISSING_MAINTENANCE_CONFIG')
    require(re.fullmatch(r'~[0-9]{6}-[a-z0-9-]{1,48}\.conf', name)
            and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', release)
            and re.fullmatch('[a-f0-9]{40}', commit), 'INVALID_RELEASE')
    base = cfg['releaseRoot'] + '/' + release
    return (f'# managed-user-release-v1\n[Service]\nWorkingDirectory={base}/packages/happy-cli\n'
            f'ExecStart=\nExecStart={cfg["nodeExecutable"]} {base}/{cfg["workerEntry"]} --config {cfg["workerConfig"]}\n'
            f'Environment=HAPPY_AUTOMATION_SOURCE_SHA={commit}\n'
            f'Environment=HAPPY_CONTROL_REMOTE_REFS_FILE={base}/remote-refs.json\n').encode()


def digest(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and not info.st_uid and info.st_nlink == 1
            and not info.st_mode & 0o022, 'UNSAFE_SYSTEM_FILE')
    return hashlib.sha256(path.read_bytes()).hexdigest()


def ctl(*args):
    return subprocess.check_output(['/usr/bin/systemctl', '--no-ask-password', *args],
                                   text=True, timeout=55).strip()


def boundary(cfg):
    props = dict(line.split('=', 1) for line in ctl('show', cfg['unit'], '--all', '-p',
        'User,Group,MainPID,InvocationID,KillMode,SendSIGKILL,NoNewPrivileges,ExecStop,ExecStopPost,ActiveState').splitlines()
        if '=' in line)
    require(props.get('User') == cfg['user']
            and props.get('Group', '') == cfg['group']
            and props.get('KillMode') == cfg['killMode']
            and props.get('NoNewPrivileges') == cfg['noNewPrivileges']
            and props.get('SendSIGKILL') == cfg['sendSIGKILL']
            and not props.get('ExecStop')
            and not props.get('ExecStopPost'), 'WORKER_BOUNDARY_CHANGED')
    return props


def change(cfg, action, name, release, commit, expected, identity):
    directory = Path(cfg['dropinDir'])
    data = render(name, release, commit, cfg)
    require(hashlib.sha256(data).hexdigest() == expected, 'DROPIN_TEMPLATE_MISMATCH')
    path = directory / name
    latest = max(directory.glob('*.conf'), default=None)
    if action == 'install':
        require((latest is None or path > latest) and not os.path.lexists(path), 'DROPIN_ORDER_CONFLICT')
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, path)
        finally:
            os.unlink(tmp.name)
    else:
        require(latest is not None and action == 'remove' and path == latest, 'DROPIN_OWNERSHIP_CHANGED')
        info = path.lstat()
        require(digest(path) == expected
                and identity == dict(dev=info.st_dev, ino=info.st_ino), 'DROPIN_OWNERSHIP_CHANGED')
        path.unlink()
    fd = os.open(directory, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    print(action, name, commit, file=sys.stderr)


def serve(peer, lines, send, cfg=None):
    if cfg is None:
        cfg = load_config()
    directory = Path(cfg['dropinDir'])
    lock_path = cfg['lock']
    unit = cfg['unit']
    expected_uid = cfg['uid']
    cgroup_re = re.compile(
        rf'0::/user\.slice/user-{expected_uid}\.slice/user@{expected_uid}\.service/app\.slice/happy-automation-maintenance-[A-Za-z0-9-]+\.service'
    )
    pid, uid, _ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(uid == expected_uid and directory.resolve(strict=True) == directory
            and directory.stat().st_uid == 0 and not directory.stat().st_mode & 0o022, 'INVALID_PEER')
    # Keep the original inode and share its lifetime with this connection.
    with open(os.open(lock_path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as lock:
        info = os.fstat(lock.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_uid, 'INVALID_LOCK')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            send({'error': 'RELEASE_LOCK_BUSY'})
            return
        send({'locked': True})
        stopped = dirty = False
        while line := lines.readline(1024):
            require(line.endswith(b'\n'), 'REQUEST_TOO_LONG')
            action = '<invalid>'
            try:
                payload = json.loads(line)
                require(isinstance(payload, list) and payload and isinstance(payload[0], str), 'INVALID_ACTION')
                action, *args = payload
                if action == 'hashes':
                    require(not args, 'INVALID_ACTION')
                    send({str(p): digest(p) for p in directory.glob('*.conf')})
                    continue
                if action == 'validate':
                    require(len(args) == 4 and all(isinstance(x, str) for x in args), 'INVALID_ACTION')
                    require(hashlib.sha256(render(*args[:3], cfg)).hexdigest() == args[3], 'DROPIN_TEMPLATE_MISMATCH')
                    boundary(cfg)
                    send(True)
                    continue
                group = Path(f'/proc/{pid}/cgroup').read_text().strip()
                require(cgroup_re.fullmatch(group), 'ISOLATED_USER_UNIT_REQUIRED')
                state = boundary(cfg)
                if action == 'stop':
                    require(len(args) == 2 and args == [state['MainPID'], state.get('InvocationID', '')], 'WORKER_CHANGED')
                    ctl('stop', unit)
                    stopped = True
                else:
                    require(stopped and state['MainPID'] == '0' and state['ActiveState'] in ('inactive', 'failed'), 'STOP_REQUIRED')
                    if action in ('install', 'remove'):
                        require(len(args) == 5 and all(isinstance(x, str) for x in args[:4])
                                and isinstance(args[4], dict), 'INVALID_ACTION')
                        change(cfg, action, *args)
                        dirty = True
                    elif action == 'reload':
                        require(not args, 'INVALID_ACTION')
                        if dirty:
                            ctl('daemon-reload')
                        dirty = False
                    elif action == 'start' and not dirty:
                        require(not args, 'INVALID_ACTION')
                        ctl('start', unit)
                        stopped = False
                    else:
                        raise RuntimeError('INVALID_ACTION')
                print(pid, action, unit, file=sys.stderr)
                send(True)
            except (RuntimeError, OSError, ValueError, TypeError, subprocess.SubprocessError) as error:
                print(action, type(error).__name__, file=sys.stderr)
                send({'error': str(error) if isinstance(error, RuntimeError) else type(error).__name__})


if __name__ == '__main__':
    try:
        serve(socket.socket(fileno=0), sys.stdin.buffer, lambda result: print(json.dumps(result), flush=True),
              cfg=load_config())
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, RuntimeError) else type(error).__name__}), flush=True)
        raise
