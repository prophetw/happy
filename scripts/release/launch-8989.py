"""Launch Happy 8989 web server.

Supports two modes:
1. Live dev mode (default when run from <happy-repo>/scripts/release/launch-8989.py):
   Runs Expo Metro web directly against the authorized local workspace with HMR/Fast
   Refresh and persistent cache (~/.cache/happy-dev-8989), auto-invalidating cache
   only when dependencies/config change. Zero 4.21 GB copies, zero full-tree hashing.
2. Legacy sealed mode (when copied into ~/.local/share/happy-dev-8989/releases/<sha>/):
   Preserves original fixed-release behavior for existing rollbacks and release tests.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
from urllib.request import ProxyHandler, build_opener

UNIT = 'happy-dev-8989.service'
RUN = Path('/run/user') / str(os.getuid())
OVERLAYS = Path.home() / '.local/share/systemd/user' / (UNIT + '.d')
LIVE_DROPIN = OVERLAYS / '~999999-happy-dev-live.conf'

DEPS_CONFIG_FILES = (
    'pnpm-lock.yaml',
    'packages/happy-app/package.json',
    'packages/happy-app/metro.config.js',
    'packages/happy-app/app.config.js',
    'patches/expected.json',
    'scripts/release/launch-8989.py',
)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def _resolve_node() -> str:
    home = Path.home()
    for cand in (
        home / '.local/share/pnpm/nodejs/22.22.0/bin/node',
        home / '.local/share/pnpm/node',
        home / '.local/node/bin/node',
    ):
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand.resolve())
    found = shutil.which('node')
    if not found or found.startswith('/mnt/c/') or found.startswith('/mnt/C/'):
        raise RuntimeError('Canonical Linux Node 22 binary not found')
    return str(Path(found).resolve())


def _canonical_path(node: str) -> str:
    home = Path.home()
    dirs = [
        str(Path(node).parent),
        str(home / '.local/share/pnpm'),
        str(home / '.local/node/bin'),
        str(home / '.local/bin'),
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
    ]
    seen = []
    for d in dirs:
        if d not in seen and os.path.isdir(d):
            seen.append(d)
    return ':'.join(seen)


def _validate_workspace(workspace: Path) -> Path:
    resolved = workspace.resolve(strict=True)
    if resolved != workspace.absolute() and workspace.is_symlink():
        raise ValueError(f'Workspace must not be a symlink: {workspace}')
    st = resolved.lstat()
    if st.st_uid != os.getuid():
        raise ValueError(f'Workspace owner mismatch: {resolved}')
    allowed_root = Path(os.environ.get('HAPPY_DEV_8989_ALLOWED_ROOT', str(Path.home() / 'code'))).resolve(strict=True)
    if not (resolved == allowed_root or resolved.is_relative_to(allowed_root)):
        raise ValueError(f'Workspace outside authorized root ({allowed_root}): {resolved}')
    for required in ('packages/happy-app/package.json', 'patches/verify.cjs', 'pnpm-lock.yaml'):
        if not (resolved / required).is_file():
            raise ValueError(f'Workspace missing required file {required}: {resolved}')
    return resolved


def deps_fingerprint(workspace: Path) -> str:
    h = hashlib.sha256()
    for rel in DEPS_CONFIG_FILES:
        p = workspace / rel
        h.update(rel.encode() + b'\0')
        if p.is_file():
            h.update(_sha256_file(p).encode() + b'\n')
        else:
            h.update(b'missing\n')
    return h.hexdigest()


def _git_head(workspace: Path):
    r = subprocess.run(['git', '-C', str(workspace), 'rev-parse', 'HEAD'],
                       capture_output=True, text=True, timeout=10)
    return r.stdout.strip() if r.returncode == 0 else None


def _default_cache_dir() -> Path:
    raw = os.environ.get('HAPPY_DEV_8989_CACHE_DIR')
    if raw:
        return Path(raw).resolve()
    return Path.home() / '.cache/happy-dev-8989'


def _relay_url(test: bool) -> str:
    if os.environ.get('HAPPY_DEV_8989_RELAY_URL'):
        return os.environ['HAPPY_DEV_8989_RELAY_URL']
    if test:
        return 'http://127.0.0.1:19890'
    return json.loads(Path('/etc/happy-control/worker.json').read_text())['relayURL']


def _ensure_wire_and_patches(workspace: Path, node: str, env: dict):
    cli = workspace / 'node_modules/expo/bin/cli'
    if not cli.exists():
        raise RuntimeError(f'Missing Expo CLI in {workspace}. Run: cd {workspace} && pnpm install --offline')
    wire_dist = workspace / 'packages/happy-wire/dist/index.mjs'
    if not wire_dist.is_file():
        subprocess.run(['pnpm', '--filter', '@slopus/happy-wire', 'build'],
                       cwd=workspace, env=env, check=True, timeout=180)
    subprocess.run([node, str(workspace / 'patches/verify.cjs'), 'app', str(workspace)],
                   cwd=workspace, env=env, check=True, timeout=30)


def _write_json(path: Path, obj: dict):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f, indent=2)
            f.write('\n')
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


def _ctl(*args):
    env = dict(os.environ, XDG_RUNTIME_DIR=str(RUN),
               DBUS_SESSION_BUS_ADDRESS=f'unix:path={RUN}/bus')
    return subprocess.check_output(['systemctl', '--user', *args], env=env, text=True, timeout=60).strip()


def _unit_state() -> dict:
    keys = 'ActiveState,SubState,MainPID,WorkingDirectory,ExecStart,DropInPaths,NRestarts,InvocationID'
    raw = _ctl('show', UNIT, '-p', keys)
    return dict(line.split('=', 1) for line in raw.splitlines() if '=' in line)


def _probe_http(port: int, verify_bundle: bool = True, workspace: Path = None) -> dict:
    opener = build_opener(ProxyHandler({}))
    with opener.open(f'http://127.0.0.1:{port}/status', timeout=15) as r:
        status_body = r.read().decode(errors='replace').strip()
        if r.status != 200 or status_body != 'packager-status:running':
            raise RuntimeError(f'Unexpected /status: {r.status} {status_body}')
    result = {'status': status_body}
    if not verify_bundle:
        return result
    with opener.open(f'http://127.0.0.1:{port}/', timeout=20) as r:
        if r.status != 200:
            raise RuntimeError(f'Unexpected / HTTP {r.status}')
        html = r.read()
    scripts = re.findall(rb'<script\b[^>]*\ssrc="([^"]+)"', html)
    if len(scripts) != 1:
        raise RuntimeError(f'Expected 1 entry script, found {len(scripts)}')
    bundle_url = scripts[0].decode()
    if not (bundle_url.startswith('/') and '.bundle?' in bundle_url):
        raise RuntimeError(f'Unexpected Metro bundle URL: {bundle_url}')
    t0 = time.monotonic()
    with opener.open(f'http://127.0.0.1:{port}{bundle_url}', timeout=120) as r:
        if r.status != 200:
            raise RuntimeError(f'Unexpected bundle HTTP {r.status}')
        bundle = r.read()
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    if workspace:
        flash = workspace / 'packages/happy-app/scripts/flashListWeb.cjs'
        node = _resolve_node()
        subprocess.run(
            [node, '-e', "require(process.argv[1]).verifyBundle(require('fs').readFileSync(0,'utf8'))", str(flash)],
            input=bundle, check=True, timeout=30,
        )
    result.update(
        bundleUrl=bundle_url,
        bundleBytes=len(bundle),
        bundleSha256=hashlib.sha256(bundle).hexdigest(),
        bundleElapsedMs=elapsed_ms,
    )
    return result


def _wait_port(port: int, timeout_s: int = 75):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(('127.0.0.1', port), 1):
                return
        except OSError:
            time.sleep(0.3)
    raise TimeoutError(f'Port {port} did not open within {timeout_s}s')


def live_overlay_content(workspace: Path) -> str:
    launcher = workspace / 'scripts/release/launch-8989.py'
    return (
        '[Service]\n'
        f'WorkingDirectory={workspace}/packages/happy-app\n'
        'ExecStart=\n'
        f'ExecStart=/usr/bin/python3 -I -B {launcher}\n'
        'StandardInput=null\n'
        'StandardOutput=journal\n'
        'StandardError=inherit\n'
        'Restart=on-failure\n'
        'RestartSec=2\n'
        'TimeoutStopSec=30\n'
    )


def run_live_server(workspace: Path, port: str, test: bool = False, clear_cache: bool = False):
    workspace = _validate_workspace(workspace)
    port_num = int(port)
    if test and (port_num < 1024 or port_num == 8989):
        raise ValueError(f'Unexpected test port: {port}')
    app = workspace / 'packages/happy-app'
    node = _resolve_node()
    path_env = _canonical_path(node)
    cache_root = _default_cache_dir()
    cache_root.mkdir(parents=True, mode=0o700, exist_ok=True)
    metro_tmp = cache_root / 'metro-tmp'
    fp_path = cache_root / 'deps-fingerprint.json'

    cur_fp = deps_fingerprint(workspace)
    prev_fp = None
    if fp_path.is_file():
        try:
            prev_fp = json.loads(fp_path.read_text()).get('fingerprint')
        except Exception:
            prev_fp = None

    should_clear = clear_cache or os.environ.get('HAPPY_DEV_8989_CLEAR_CACHE') == '1' or (prev_fp is not None and prev_fp != cur_fp)
    if should_clear and metro_tmp.exists() and not metro_tmp.is_symlink():
        shutil.rmtree(metro_tmp, ignore_errors=True)
    metro_tmp.mkdir(parents=True, mode=0o700, exist_ok=True)

    relay = _relay_url(test)
    owner_url = (relay.rstrip('/') + '/') if test else 'http://127.0.0.1:18989/'
    env = dict(
        HOME=str(Path.home()),
        PATH=path_env,
        PWD=str(app),
        TMPDIR=str(metro_tmp),
        BROWSER='none',
        APP_ENV='development',
        HAPPY_DEV_8989='1',
        EXPO_NO_DOTENV='1',
        EXPO_NO_TELEMETRY='1',
        EXPO_PUBLIC_DISABLE_ANALYTICS='1',
        EXPO_PUBLIC_HAPPY_SERVER_URL=relay,
        HAPPY_WORKSPACE_OWNER_URL=owner_url,
    )
    _ensure_wire_and_patches(workspace, node, env)
    _write_json(fp_path, {'fingerprint': cur_fp, 'updatedAt': time.time()})
    _write_json(cache_root / 'live-state.json', {
        'mode': 'live-dev',
        'workspace': str(workspace),
        'port': port_num,
        'depsFingerprint': cur_fp,
        'gitHead': _git_head(workspace),
        'cacheCleared': should_clear,
        'startedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    })

    cli = workspace / 'node_modules/expo/bin/cli'
    argv = [node, str(cli), 'start', '--web', '--port', str(port_num), '--max-workers', '4', '--localhost']
    if should_clear:
        argv.append('--clear')
    os.chdir(app)
    os.execve(node, argv, env)


def run_legacy_sealed(root: Path, port: str, test: bool):
    """Original fixed-release launcher preserved for backward compatibility."""
    app = root / 'packages/happy-app'
    node = (root / 'node-path').read_text().strip()
    if test and (int(port) < 1024 or int(port) == 8989):
        raise ValueError('Unexpected test port')
    relay = ('http://127.0.0.1:19890' if test else
             json.loads(Path('/etc/happy-control/worker.json').read_text())['relayURL'])
    cache = root / 'metro-8989'
    cache.mkdir(mode=0o700, exist_ok=True)
    env = dict(HOME=str(Path.home()), PATH=str(Path(node).parent) + ':/usr/bin:/bin',
               PWD=str(app), TMPDIR=str(cache), CI='1', BROWSER='none',
               EXPO_NO_DOTENV='1', EXPO_NO_TELEMETRY='1', EXPO_PUBLIC_HAPPY_SERVER_URL=relay,
               HAPPY_WORKSPACE_OWNER_URL=relay + '/' if test else 'http://127.0.0.1:18989/',
               HAPPY_BUILD_COMMIT_SHA=(root / 'source-sha').read_text().strip(),
               HAPPY_BUILD_COMMIT_TIMESTAMP=(root / 'build-time').read_text().strip())
    os.chdir(app)
    os.execve(node, [node, str(root / 'node_modules/expo/bin/cli'), 'start', '--web', '--port',
                     port, '--max-workers', '4', '--localhost'], env)


def cmd_status(workspace: Path, verify_bundle: bool = False) -> dict:
    workspace = _validate_workspace(workspace)
    st = _unit_state()
    cache_root = _default_cache_dir()
    state_file = cache_root / 'live-state.json'
    live_state = json.loads(state_file.read_text()) if state_file.is_file() else None
    cur_fp = deps_fingerprint(workspace)
    is_live_mode = (
        st.get('WorkingDirectory') == str(workspace / 'packages/happy-app')
        and str(workspace / 'scripts/release/launch-8989.py') in st.get('ExecStart', '')
    )
    info = {
        'mode': 'live-dev' if is_live_mode else 'legacy-fixed',
        'workspace': str(workspace),
        'activeState': st.get('ActiveState'),
        'subState': st.get('SubState'),
        'pid': int(st['MainPID']) if st.get('MainPID', '').isdigit() else None,
        'workingDirectory': st.get('WorkingDirectory'),
        'depsFingerprint': cur_fp,
        'runningDepsFingerprint': (live_state or {}).get('depsFingerprint') if is_live_mode else None,
        'depsChanged': bool(is_live_mode and live_state and live_state.get('depsFingerprint') != cur_fp),
        'gitHead': _git_head(workspace),
    }
    try:
        info['http'] = _probe_http(8989, verify_bundle=verify_bundle, workspace=workspace if verify_bundle else None)
        info['healthy'] = st.get('ActiveState') == 'active'
    except Exception as exc:
        info['httpError'] = str(exc)
        info['healthy'] = False
    return info


def cmd_ensure_live(workspace: Path, restart: bool = False, clear_cache: bool = False) -> dict:
    workspace = _validate_workspace(workspace)
    t0 = time.monotonic()
    node = _resolve_node()
    env = dict(os.environ, PATH=_canonical_path(node), npm_config_registry='https://registry.npmmirror.com')
    _ensure_wire_and_patches(workspace, node, env)

    before = cmd_status(workspace, verify_bundle=False)
    desired_overlay = live_overlay_content(workspace)
    overlay_matches = LIVE_DROPIN.is_file() and not LIVE_DROPIN.is_symlink() and LIVE_DROPIN.read_text() == desired_overlay

    if (before['mode'] == 'live-dev' and before['healthy'] and overlay_matches
            and not before['depsChanged'] and not restart and not clear_cache):
        probe = _probe_http(8989, verify_bundle=True, workspace=workspace)
        return {
            'action': 'already_live',
            'mode': 'live-dev',
            'workspace': str(workspace),
            'pid': before['pid'],
            'restarted': False,
            'http': probe,
            'elapsedMs': int((time.monotonic() - t0) * 1000),
        }

    prior_overlay = LIVE_DROPIN.read_text() if LIVE_DROPIN.is_file() else None
    OVERLAYS.mkdir(parents=True, mode=0o700, exist_ok=True)
    wrote_overlay = False
    if not overlay_matches:
        tmp = LIVE_DROPIN.with_name(f'.{LIVE_DROPIN.name}.{os.getpid()}.tmp')
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                f.write(desired_overlay)
            os.replace(tmp, LIVE_DROPIN)
            wrote_overlay = True
        finally:
            if tmp.exists():
                tmp.unlink()

    if clear_cache:
        metro_tmp = _default_cache_dir() / 'metro-tmp'
        if metro_tmp.exists() and not metro_tmp.is_symlink():
            shutil.rmtree(metro_tmp, ignore_errors=True)

    try:
        _ctl('daemon-reload')
        _ctl('restart', UNIT)
        _wait_port(8989, timeout_s=75)
        probe = _probe_http(8989, verify_bundle=True, workspace=workspace)
        after = _unit_state()
        if after.get('ActiveState') != 'active' or after.get('WorkingDirectory') != str(workspace / 'packages/happy-app'):
            raise RuntimeError(f'Unexpected post-restart 8989 state: {after}')
        return {
            'action': 'switched_to_live_dev' if before['mode'] != 'live-dev' else 'restarted',
            'mode': 'live-dev',
            'workspace': str(workspace),
            'pid': int(after['MainPID']),
            'restarted': True,
            'cacheCleared': clear_cache or before['depsChanged'],
            'dropIn': str(LIVE_DROPIN),
            'http': probe,
            'elapsedMs': int((time.monotonic() - t0) * 1000),
        }
    except BaseException:
        if wrote_overlay:
            if prior_overlay is not None:
                LIVE_DROPIN.write_text(prior_overlay)
            elif LIVE_DROPIN.exists():
                LIVE_DROPIN.unlink()
            try:
                _ctl('daemon-reload')
                _ctl('restart', UNIT)
            except Exception:
                pass
        raise


def main():
    here = Path(__file__).resolve()
    root = here.parent
    # Preserve exact legacy invocation for sealed releases: launch-8989.py [test_port]
    if (root / 'source-sha').is_file() and (root / 'node-path').is_file():
        test = len(sys.argv) > 1
        port = sys.argv[1] if test else '8989'
        run_legacy_sealed(root, port, test)
        return

    default_ws = here.parents[2]
    # Fast path for numeric positional port: launch-8989.py <port>
    if len(sys.argv) == 2 and sys.argv[1].isdigit():
        run_live_server(default_ws, sys.argv[1], test=True)
        return

    p = argparse.ArgumentParser(description='Happy 8989 lightweight live dev server')
    p.add_argument('--workspace', type=Path, default=default_ws)
    p.add_argument('--port', default='8989')
    p.add_argument('--test', action='store_true')
    p.add_argument('--clear-cache', action='store_true')
    p.add_argument('--status', action='store_true')
    p.add_argument('--verify-bundle', action='store_true')
    p.add_argument('--ensure-live', action='store_true')
    p.add_argument('--restart', action='store_true')
    args = p.parse_args()

    if args.status:
        print(json.dumps(cmd_status(args.workspace, verify_bundle=args.verify_bundle), indent=2))
        return
    if args.ensure_live:
        if args.workspace.resolve() == Path.home()/'code/dot-release/happy':
            raise ValueError('The rotating release checkout cannot serve 8989')
        if not re.search(r'/dot-publish-[0-9]+\.service$', Path('/proc/self/cgroup').read_text()):
            queue = Path.home() / 'code/testLoop/scripts/dot-publish.py'
            os.execv(sys.executable, [sys.executable, '-IB', str(queue), 'dev', str(here), *sys.argv[1:]])
        directory = Path(_unit_state().get('WorkingDirectory', '/'))
        if directory.is_relative_to(Path.home()/'.local/share/happy-dev-8989/releases'):
            # Restart the installed snapshot without pointing the unit at a checkout.
            sys.path.insert(0, str(here.parent))
            import preview
            commit = directory.parents[1].name
            if not re.fullmatch('[a-f0-9]{40}', commit) or directory != preview.BASE/commit/'packages/happy-app':
                raise ValueError('Unknown fixed 8989 directory')
            preview.idle()
            if args.clear_cache:
                cache = preview.BASE/commit/'metro-8989'
                if cache.is_dir() and cache.resolve() == cache:
                    shutil.rmtree(cache)
            _ctl('restart', UNIT)
            _wait_port(8989)
            preview.live(commit)
            return
        print(json.dumps(cmd_ensure_live(args.workspace, restart=args.restart, clear_cache=args.clear_cache), indent=2))
        return
    run_live_server(args.workspace, args.port, test=args.test or args.port != '8989', clear_cache=args.clear_cache)


if __name__ == '__main__':
    main()
