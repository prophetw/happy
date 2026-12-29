"""Fixed 8989 release, using the same locks as the local Web and Owner operators."""
from contextlib import ExitStack
import fcntl
from pathlib import Path
import os
import re
import shutil
import signal
import sys
import socket
import subprocess
import time
from urllib.request import build_opener, ProxyHandler
from artifacts import HOME, ROOT, digest, flash, output, require, sha, one, read

UNIT = 'happy-dev-8989.service'
STATE = HOME / '.local/state'
BASE = HOME / '.local/share/happy-dev-8989/releases'
OVERLAYS = HOME / '.local/share/systemd/user' / (UNIT + '.d')
RUN = Path('/run/user') / str(os.getuid())


def page(port, commit):
    def get(path):
        with build_opener(ProxyHandler({})).open(f'http://127.0.0.1:{port}' + path, timeout=240) as r:
            require(r.status == 200, 'Metro response')
            return r.read()
    require(get('/status') == b'packager-status:running', 'Metro status')
    url = one(re.findall(rb'<script\b[^>]*\ssrc="([^"]+)"', get('/'))).decode()
    require(url.startswith('/') and '.bundle?' in url, 'Metro bundle URL')
    data = get(url)
    require(set(re.findall(rb'buildCommitSha["\\ :]+([a-f0-9]{40})', data)) == {commit.encode()}, 'Metro commit')
    flash(data)
    print('Metro', commit, digest(data))


def probe(root, commit):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    p = subprocess.Popen([sys.executable, '-IB', root / 'launch-8989.py', str(port)], start_new_session=True)
    try:
        wait_port(port)
        require(p.poll() is None, 'Metro exited')
        page(port, commit)
        require(p.poll() is None, 'Metro stopped')
    finally:
        if p.poll() is None:
            os.killpg(p.pid, signal.SIGTERM)
        p.wait(timeout=45)


def wait_port(port):
    for _ in range(70):
        try:
            with socket.create_connection(('127.0.0.1', port), 1):
                return
        except OSError:
            time.sleep(1)
    raise TimeoutError(port)


def prepare(src, root, commit, env):
    # The checkout is permanent. Only committed inputs, prepared dependencies
    # and the just-built wire package may enter the fixed runtime.
    root.mkdir(mode=0o700)
    with subprocess.Popen(['git', 'archive', commit], cwd=src, stdout=subprocess.PIPE) as archive:
        subprocess.run(['tar', '-x', '-C', root], stdin=archive.stdout, check=True)
        require(archive.wait() == 0, 'Incomplete 8989 archive')
    for path in [src/'node_modules', *(src/'packages').glob('*/node_modules'), src/'packages/happy-wire/dist']:
        require(path.resolve() == path and path.is_dir(), 'Unsafe runtime input')
        subprocess.run(['cp', '-a', '--reflink=auto', path, root/path.relative_to(src)], check=True)
    shutil.copyfile(ROOT / 'scripts/release/launch-8989.py', root / 'launch-8989.py')
    (root / 'node-path').write_text(str(Path(shutil.which('node')).resolve()))
    (root / 'source-sha').write_text(commit + '\n')
    (root / 'build-time').write_text(env['HAPPY_BUILD_COMMIT_TIMESTAMP'] + '\n')
    entries = ['launch-8989.py', 'node-path', 'source-sha', 'build-time', 'pnpm-lock.yaml',
               'packages/happy-app/metro.config.js', 'packages/happy-app/scripts/flashListWeb.cjs',
               'node_modules/expo/bin/cli', 'packages/happy-wire/dist/index.mjs']
    for package, pin in read(root / 'patches/expected.json').items():
        entries.extend('node_modules/' + package + '/' + file for file in pin['files'])
    (root / 'fixed-entry.sha256').write_text(''.join(sha(root / f) + '  ' + f + '\n' for f in entries))
    probe(root, commit)
    shutil.rmtree(root / 'metro-8989')


def ctl(*args):
    return output('systemctl', '--user', *args, env=dict(os.environ, XDG_RUNTIME_DIR=str(RUN),
                  DBUS_SESSION_BUS_ADDRESS=f'unix:path={RUN}/bus'), timeout=120)


def state():
    keys = 'WorkingDirectory,ExecStart,DropInPaths,MainPID,InvocationID,ActiveState,NRestarts'
    return dict(line.split('=', 1) for line in ctl('show', UNIT, '-p', keys).splitlines())


DEV = HOME / 'code/happy'
DEV_DROP = OVERLAYS / '~999999-happy-dev-live.conf'


def served_root(commit):
    return DEV if commit == 'live-dev' else BASE / commit


def live(commit):
    s = state()
    root = served_root(commit)
    pid = s['MainPID']
    if commit == 'live-dev':
        require(s['ActiveState'] == 'active' and s['WorkingDirectory'] == str(DEV/'packages/happy-app')
                and str(DEV/'scripts/release/launch-8989.py') in s['ExecStart']
                and Path('/proc', pid, 'cwd').resolve() == DEV/'packages/happy-app', 'Unexpected live-dev service')
        with build_opener(ProxyHandler({})).open('http://127.0.0.1:8989/status', timeout=10) as response:
            require(response.read() == b'packager-status:running', 'Metro status')
        return s
    require(s['ActiveState'] == 'active' and s['NRestarts'] == '0' and
            s['WorkingDirectory'] == str(root / 'packages/happy-app') and
            str(root / 'launch-8989.py') in s['ExecStart'] and
            Path('/proc', pid, 'cwd').resolve() == root / 'packages/happy-app' and
            'pid=' + pid + ',' in output('ss', '-Htlpn', '( sport = :8989 )'), 'Unexpected 8989 process')
    subprocess.run(['sha256sum', '--quiet', '-c', 'fixed-entry.sha256'], cwd=root, check=True)
    page(8989, commit)
    return s


def idle():
    require(not output('ss', '-ntH', 'state', 'established', '( sport = :8989 )'), '8989 in use')


def locks():
    return [STATE / 'happy-web-static-publish.lock',
             one(STATE.glob('workspace-gray-*/happy-workspace-owner-8989-release.lock')), RUN / 'testloop-release-switch.lock']


def overlay(dest):
    return (f'[Service]\nWorkingDirectory={dest}/packages/happy-app\nExecStart=\n'
                    f'ExecStart=/usr/bin/python3 -I {dest}/launch-8989.py\nStandardOutput=journal\nStandardError=inherit\n')


def open_lock(path):
    allow_create = (path == RUN / 'testloop-release-switch.lock'
                    and RUN.resolve(strict=True) == RUN and RUN.lstat().st_uid == os.getuid())
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | (os.O_CREAT if allow_create else 0), 0o600)
    f = os.fdopen(fd, 'rb')
    info = os.fstat(fd)
    require(os.path.realpath(path) == str(path) and info.st_uid == os.getuid() and info.st_nlink == 1, 'Unsafe lock: ' + str(path))
    return f


def interrupted_stage(out, meta, receipt):
    """Only resume our original inode, before any switch intent was written."""
    import storage as s
    dest = BASE / meta['sourceSHA']
    for path in (receipt, receipt.with_suffix('.pending'), out/'published.json', out/'accepted.json',
                 out/'artifact', out/'.keep', dest/'.keep'):
        require(not os.path.lexists(path), '8989 publication state requires review')
    s.private(dest)
    require(s.identity(dest) == meta['artifactIdentity'], 'Unrecognized staged directory')
    require(not any(str(dest) in f.read_text() for f in OVERLAYS.glob('*.conf')),
            '8989 staged directory still referenced')
    s.idle([dest])
    return dest


def switch(args, meta, receipt, write, inventory):
    import storage as s
    commit = meta['sourceSHA']
    undo = args.action == 'rollback'
    dest = BASE / commit
    if undo:
        require(inventory(dest, True) == read(args.out / 'manifest.json'), 'Installed directory changed')
        return _activate(args, receipt, write, commit, dest, undo)
    artifact = args.out / 'artifact'
    managed = args.out == s.STATE / '8989' / 'builds' / args.request
    pending = receipt.with_suffix('.pending')
    require(not os.path.lexists(receipt) and not os.path.lexists(pending), 'Request already used')
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    s.identity(BASE)
    if managed and not os.path.lexists(artifact):
        interrupted_stage(args.out, meta, receipt)
    else:
        require(not os.path.lexists(dest), 'Fixed directory already exists, review before retry')
        if managed:
            # prepare() already isolated every dependency from the mutable checkout.
            s.private(artifact)
            require(s.identity(artifact) == meta['artifactIdentity']
                    and not os.path.lexists(args.out/'.keep'), '8989 candidate changed or protected')
            artifact.rename(dest)
        else:
            shutil.copytree(artifact, dest, symlinks=True)
    owner = s.identity(dest)
    try:
        require(inventory(dest, True) == read(args.out / 'manifest.json'), 'Staged files changed')
        probe(dest, commit)
        _activate(args, receipt, write, commit, dest, undo)
    except BaseException:
        # After a switch intent, leave the fixed tree intact for recovery.
        if not os.path.lexists(pending) and not os.path.lexists(receipt) and s.identity(dest) == owner:
            if managed:
                require(not os.path.lexists(artifact), 'Candidate path reused')
                dest.rename(artifact)
            else:
                shutil.rmtree(dest)
        raise


def _activate(args, receipt, write, commit, dest, undo):
    with ExitStack() as stack:
        for path in locks():
            fcntl.flock(stack.enter_context(open_lock(path)), fcntl.LOCK_EX | fcntl.LOCK_NB)
        if undo:
            r = read(receipt)
            import retention
            cur = state()
            same_release = (cur['DropInPaths'].split()[-1] == r['drop']
                            and cur['WorkingDirectory'] == str(dest / 'packages/happy-app'))
            require(r['seal'] == args.seal and (retention.matches(receipt, r, cur['InvocationID'], commit) or same_release),
                    'Later 8989 release')
            old, drop = r['old'], Path(r['drop'])
        else:
            current_app = Path(state()['WorkingDirectory'])
            old = 'live-dev' if current_app == DEV/'packages/happy-app' else current_app.parents[1].name
            require(old == args.baseline, '8989 baseline changed')
            if old != 'live-dev':
                require(re.fullmatch('[a-f0-9]{40}', old), 'Unknown 8989 source')
                subprocess.run(['git', 'merge-base', '--is-ancestor', old, commit], check=True)
            drop = OVERLAYS / f'~999999-release-{time.time_ns()}-{commit[:12]}.conf'
            rollback = DEV_DROP if old == 'live-dev' else BASE / old / 'fixed-entry.sha256'
            r = dict(old=old, drop=str(drop), seal=args.seal, rollback=sha(rollback))
        rollback = DEV_DROP if old == 'live-dev' else BASE / old / 'fixed-entry.sha256'
        require(sha(rollback) == r['rollback'], 'Recovery manifest changed')
        if old != 'live-dev':
            subprocess.run(['sha256sum', '--quiet', '-c', 'fixed-entry.sha256'], cwd=BASE / old, check=True)
        prev, next_commit = (commit, old) if undo else (old, commit)
        before = live(prev)
        contents = overlay(dest)
        pin = ctl('cat', UNIT)
        idle()
        time.sleep(3)
        require(pin == ctl('cat', UNIT) and before == state(), '8989 changed')
        idle()
        if undo:
            require(before['DropInPaths'].split()[-1] == str(drop) and drop.read_text() == contents,
                    'Later or changed drop-in')
            drop.unlink()
        else:
            write(receipt.with_suffix('.pending'), r)
            with drop.open('x') as f:
                f.write(contents)
        restarting = False
        try:
            ctl('daemon-reload')
            s = state()
            require(s['InvocationID'] == before['InvocationID'] and s['MainPID'] == before['MainPID'] and
                    s['WorkingDirectory'] == str(served_root(next_commit) / 'packages/happy-app') and
                    str(served_root(next_commit) / ('scripts/release/launch-8989.py' if next_commit == 'live-dev' else 'launch-8989.py')) in s['ExecStart'], 'Unexpected effective unit')
            idle()
            restarting = True
            ctl('restart', UNIT)
            wait_port(8989)
            current = live(next_commit)
            require(current['InvocationID'] != before['InvocationID'], 'Restart did not switch')
            if not undo:
                write(receipt, dict(r, after=current['InvocationID']))
            else:
                write(receipt.with_suffix('.rollback.json'), dict(seal=args.seal, restored=old,
                      after=current['InvocationID'], receipt=sha(receipt)))
        except BaseException:
            if undo:
                with drop.open('x') as f:
                    f.write(contents)
            else:
                require(drop.read_text() == contents, 'Changed drop-in, manual recovery required')
                drop.unlink()
            ctl('daemon-reload')
            if restarting:
                ctl('restart', UNIT)
                wait_port(8989)
            live(prev)
            raise
