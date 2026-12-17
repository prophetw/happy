"""Socket-activated system boundary. No imports, paths or commands from a checkout."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import stat
import struct
import subprocess
import sys
import tempfile

UNIT = 'happy-automation-worker.service'
DIRECTORY = Path('/etc/systemd/system') / (UNIT + '.d')
LOCK = '/var/lib/happy-automation-maintenance/.worker-release.lock'
NODE = '/home/dev/.local/share/pnpm/nodejs/22.22.0/bin/node'
WORKER = 'packages/happy-cli/bin/happy-control-worker.mjs'
CONFIG = '/etc/happy-control/worker.json'


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def render(name, release, commit):
    require(re.fullmatch(r'~[0-9]{6}-[a-z0-9-]{1,48}\.conf', name)
            and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}', release)
            and re.fullmatch('[a-f0-9]{40}', commit), 'INVALID_RELEASE')
    base = '/home/dev/.local/share/happy-automation/releases/' + release
    return (f'# managed-user-release-v1\n[Service]\nWorkingDirectory={base}/packages/happy-cli\n'
            f'ExecStart=\nExecStart={NODE} {base}/{WORKER} --config {CONFIG}\n'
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


def boundary():
    props = dict(line.split('=', 1) for line in ctl('show', UNIT, '--all', '-p',
        'User,Group,MainPID,InvocationID,KillMode,SendSIGKILL,NoNewPrivileges,ExecStop,ExecStopPost,ActiveState').splitlines())
    require(props['User'] == props['Group'] == 'dev' and props['KillMode'] == 'process'
            and props['NoNewPrivileges'] == 'yes' and props['SendSIGKILL'] == 'no'
            and not props.get('ExecStop') and not props.get('ExecStopPost'), 'WORKER_BOUNDARY_CHANGED')
    return props


def change(action, name, release, commit, expected, identity):
    data = render(name, release, commit)
    require(hashlib.sha256(data).hexdigest() == expected, 'DROPIN_TEMPLATE_MISMATCH')
    path = DIRECTORY / name
    latest = max(DIRECTORY.glob('*.conf'))
    if action == 'install':
        require(path > latest and not os.path.lexists(path), 'DROPIN_ORDER_CONFLICT')
        with tempfile.NamedTemporaryFile(dir=DIRECTORY, delete=False) as tmp:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
        try:
            os.link(tmp.name, path)
        finally:
            os.unlink(tmp.name)
    else:
        info = path.lstat()
        require(action == 'remove' and path == latest and digest(path) == expected
                and identity == dict(dev=info.st_dev, ino=info.st_ino), 'DROPIN_OWNERSHIP_CHANGED')
        path.unlink()
    fd = os.open(DIRECTORY, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    print(action, name, commit, file=sys.stderr)


def serve(peer, lines, send):
    pid, uid, _ = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    require(uid == 1000 and DIRECTORY.resolve(strict=True) == DIRECTORY
            and DIRECTORY.stat().st_uid == 0 and not DIRECTORY.stat().st_mode & 0o022, 'INVALID_PEER')
    # Keep the original inode and share its lifetime with this connection.
    with open(os.open(LOCK, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as lock:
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
            try:
                action, *args = json.loads(line)
                if action == 'hashes':
                    send({str(p): digest(p) for p in DIRECTORY.glob('*.conf')})
                    continue
                if action == 'validate':
                    require(hashlib.sha256(render(*args[:3])).hexdigest() == args[3], 'DROPIN_TEMPLATE_MISMATCH')
                    boundary()
                    send(True)
                    continue
                group = Path(f'/proc/{pid}/cgroup').read_text().strip()
                require(re.fullmatch(r'0::/user\.slice/user-1000\.slice/user@1000\.service/app\.slice/happy-automation-maintenance-[A-Za-z0-9-]+\.service', group),
                        'ISOLATED_USER_UNIT_REQUIRED')
                state = boundary()
                if action == 'stop':
                    require(args == [state['MainPID'], state.get('InvocationID', '')], 'WORKER_CHANGED')
                    ctl('stop', UNIT)
                    stopped = True
                else:
                    require(stopped and state['MainPID'] == '0' and state['ActiveState'] in ('inactive', 'failed'), 'STOP_REQUIRED')
                    if action in ('install', 'remove'):
                        change(action, *args)
                        dirty = True
                    elif action == 'reload':
                        if dirty:
                            ctl('daemon-reload')
                        dirty = False
                    elif action == 'start' and not dirty:
                        ctl('start', UNIT)
                        stopped = False
                    else:
                        raise RuntimeError('INVALID_ACTION')
                print(pid, action, UNIT, file=sys.stderr)
                send(True)
            except (RuntimeError, OSError, subprocess.SubprocessError) as error:
                print(action, type(error).__name__, file=sys.stderr)
                send({'error': str(error) if isinstance(error, RuntimeError) else type(error).__name__})


if __name__ == '__main__':
    try:
        serve(socket.socket(fileno=0), sys.stdin.buffer, lambda result: print(json.dumps(result), flush=True))
    except Exception as error:
        print(json.dumps({'error': str(error) if isinstance(error, RuntimeError) else type(error).__name__}), flush=True)
        raise
