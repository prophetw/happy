#!/usr/bin/python3
"""Manifest-driven managed Happy Worker release orchestrator (python3 -I safe)."""
import argparse
import base64
from contextlib import ExitStack
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse

COMMIT_RE = re.compile(r'^[a-f0-9]{40}$')
SHA256_RE = re.compile(r'^[a-f0-9]{64}$')
ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,95}$')
STAGE_ID_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,47}$')
UNIT_BASE_RE = re.compile(r'^happy-automation-maintenance-[A-Za-z0-9-]+$')

CLI = 'packages/happy-cli/bin/happy.mjs'
REST = 'packages/happy-agent/dist/automation/rest/index.mjs'
DEFAULT_POLICY = {'projectConcurrency': 5, 'machineConcurrency': None, 'projectOverrides': {}}
HELPER_FILES = (
    'worker-release.py',
    'worker-release-switch.py',
    'queue-check.mjs',
    'resume-compat-probe.mjs',
    'check-worker-queue.mjs',
)


def load_switch_module():
    """Load worker-release-switch.py explicitly by file path so python3 -I works anywhere."""
    here = Path(__file__).resolve().parent
    for candidate in (here / 'worker-release-switch.py', here / 'site-99-55' / 'worker-release-switch.py'):
        if candidate.is_file():
            spec = importlib.util.spec_from_file_location('worker_release_switch', candidate)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
    raise RuntimeError('WORKER_RELEASE_SWITCH_MODULE_MISSING')


m = load_switch_module()
WORKER = m.WORKER


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


QUEUE_EXCLUDES = ('worktrees', 'temporary', 'workspace-locks', '.payload-key')


def check_queue_capacity(ledger, destination, copies):
    # Budget independent copies, including small files, before stopping a writer.
    # Do not follow queue links or walk checkouts. This is not a consistency proof.
    fs = os.statvfs(destination)
    block = fs.f_frsize
    required = 16 * 1024**2  # manifests, status and handoff evidence
    entries = 0

    def failed(error):
        raise error

    require(ledger.resolve(strict=True) == ledger and ledger.is_dir(), 'QUEUE_PATH_CHANGED')
    for _, dirs, files, fd in os.fwalk(ledger, onerror=failed, follow_symlinks=False):
        dirs[:] = [name for name in dirs if name not in QUEUE_EXCLUDES]
        required += block
        entries += 1
        for name in files:
            if name in QUEUE_EXCLUDES:
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            require(stat.S_ISREG(info.st_mode), 'UNSAFE_SNAPSHOT_FILE')
            required += ((info.st_size + block - 1) // block) * block
            entries += 1
    # Recovery must be able to consume the reserve if a forward check failed.
    reserve = 4096 * 1024**2 if copies > 1 else 0
    require(fs.f_bavail * block >= required * copies + reserve
            and (not fs.f_files or fs.f_favail >= entries * copies + 128), 'INSUFFICIENT_COLD_BACKUP_SPACE')


def read_json(path):
    return json.loads(Path(path).read_text())


SOCKET = '/run/happy-worker-maintenance.sock'
USER_ROOT = Path('/home/dev/.local/state/happy-worker-maintenance')
MAINTENANCE_CONFIG = Path('/usr/local/lib/happy-worker-maintenance/config.json')


def load_maintenance_config(config_path=None):
    """Load root-owned host maintenance config when installed; fail closed if tampered."""
    path = Path(config_path) if config_path is not None else MAINTENANCE_CONFIG
    if not os.path.lexists(path):
        return None
    parent = path.parent
    require(parent.resolve(strict=True) == parent, 'UNSAFE_MAINTENANCE_CONFIG')
    pinfo = parent.lstat()
    require(stat.S_ISDIR(pinfo.st_mode) and pinfo.st_uid == 0 and not pinfo.st_mode & 0o022,
            'UNSAFE_MAINTENANCE_CONFIG')
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and not info.st_mode & 0o022 and path.resolve(strict=True) == path,
            'UNSAFE_MAINTENANCE_CONFIG')
    cfg = json.loads(path.read_text())
    require(isinstance(cfg, dict) and cfg.get('schemaVersion') == 1, 'INVALID_MAINTENANCE_CONFIG')
    required_str = (
        'unit', 'user', 'home', 'killMode', 'sendSIGKILL', 'noNewPrivileges',
        'dropinDir', 'workerConfig', 'workerEntry', 'nodeExecutable', 'releaseRoot',
        'profile', 'queueBaseDir', 'machineIdFile', 'globalCli', 'globalCliMode',
        'socket', 'userRoot',
    )
    require(all(isinstance(cfg.get(k), str) and cfg.get(k) for k in required_str), 'INVALID_MAINTENANCE_CONFIG')
    require(isinstance(cfg.get('group', ''), str), 'INVALID_MAINTENANCE_CONFIG')
    require(type(cfg.get('uid')) is int and cfg['uid'] > 0
            and type(cfg.get('gid')) is int and cfg['gid'] >= 0, 'INVALID_MAINTENANCE_CONFIG')
    entry = pwd.getpwuid(cfg['uid'])
    require(entry.pw_name == cfg['user'] and entry.pw_gid == cfg['gid'], 'INVALID_MAINTENANCE_CONFIG')
    require(cfg['globalCliMode'] in ('symlink', 'preserve'), 'INVALID_MAINTENANCE_CONFIG')
    locks = cfg.get('locks')
    require(isinstance(locks, list) and len(locks) >= 1
            and all(isinstance(item, dict) and isinstance(item.get('path'), str)
                    and type(item.get('expectedUid')) is int for item in locks)
            and locks[0]['expectedUid'] == 0, 'INVALID_MAINTENANCE_CONFIG')
    return cfg


def user_manager(env=None):
    expected_uid = env['uid'] if env and 'uid' in env else 1000
    require(os.geteuid() == expected_uid, 'DEV_USER_REQUIRED')
    runtime = Path(f'/run/user/{expected_uid}')
    bus = runtime / 'bus'
    require(bus.is_socket() and bus.lstat().st_uid == expected_uid, 'USER_MANAGER_UNAVAILABLE')
    node_dir = (str(Path(env['nodeExecutable']).parent)
                if env and env.get('nodeExecutable')
                else '/home/dev/.local/share/pnpm/nodejs/22.22.0/bin')
    os.environ.update(XDG_RUNTIME_DIR=str(runtime), DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(bus),
                      PATH=f'{node_dir}:/usr/bin:/bin',
                      GIT_TERMINAL_PROMPT='0', GIT_SSH_COMMAND='/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=10')
    os.umask(0o077)


def worker_gate(stack, socket_path=None):
    conn = stack.enter_context(socket.socket(socket.AF_UNIX))
    conn.settimeout(65)
    conn.connect(socket_path or SOCKET)
    require(struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1] == 0,
            'UNTRUSTED_MAINTENANCE_SOCKET')
    stream = stack.enter_context(conn.makefile('rb'))

    def request(*args):
        if args:
            conn.sendall(json.dumps(args).encode() + b'\n')
        line = stream.readline(256 * 1024)
        require(line.endswith(b'\n'), 'MAINTENANCE_CONNECTION_LOST')
        value = json.loads(line)
        if isinstance(value, dict) and 'error' in value:
            raise RuntimeError(value['error'])
        return value

    require(request() == {'locked': True}, 'RELEASE_LOCK_CHANGED')
    return request


def is_missing_nonroot_lock(exc, env):
    """Return True only when FileNotFoundError refers to a configured non-root lock."""
    if not isinstance(exc, FileNotFoundError) or exc.filename is None:
        return False
    missing = str(exc.filename)
    default_uid = env.get('uid', 1000)
    return any(
        str(item['path']) == missing and item.get('expectedUid', default_uid) != 0
        for item in env.get('locks', ())
    )


def default_runtime_env(config_path=None):
    cfg = load_maintenance_config(config_path)
    if cfg is not None:
        return {
            'fromConfig': True,
            'userMode': os.geteuid() != 0,
            'unit': cfg['unit'],
            'user': cfg['user'],
            'uid': cfg['uid'],
            'gid': cfg['gid'],
            'group': cfg.get('group', ''),
            'sendSIGKILL': cfg['sendSIGKILL'],
            'workerConfig': cfg['workerConfig'],
            'releaseRoot': cfg['releaseRoot'],
            'dev': Path(cfg['home']),
            'profile': Path(cfg['profile']),
            'globalCli': Path(cfg['globalCli']),
            'globalCliMode': cfg['globalCliMode'],
            'nodeExecutable': cfg['nodeExecutable'],
            'dropinDir': Path(cfg['dropinDir']),
            'machineIdFile': Path(cfg['machineIdFile']),
            'queueBaseDir': Path(cfg['queueBaseDir']),
            'socket': cfg['socket'],
            'userRoot': Path(cfg['userRoot']),
            'locks': cfg['locks'],
        }
    dev = Path('/home/dev')
    return {
        'userMode': os.geteuid() != 0,
        'user': 'dev',
        'uid': 1000,
        'gid': 1000,
        'sendSIGKILL': 'no',
        'globalCliMode': 'symlink',
        'socket': SOCKET,
        'userRoot': USER_ROOT,
        'dev': dev,
        'profile': dev / '.happy',
        'globalCli': dev / '.local/bin/happy',
        'nodeExecutable': str(dev / '.local/share/pnpm/nodejs/22.22.0/bin/node'),
        'dropinDir': Path('/etc/systemd/system/happy-automation-worker.service.d'),
        'machineIdFile': Path('/etc/machine-id'),
        'queueBaseDir': dev / '.local/state/happy-control/machines',
        'locks': [
            {'path': '/var/lib/happy-automation-maintenance/.worker-release.lock', 'expectedUid': 0},
            {'path': str(dev / '.local/state/happy-web-static-publish.lock'), 'expectedUid': 1000},
            {'path': str(dev / '.local/state/workspace-gray-6a73b2c.cVn0BpAS/happy-workspace-owner-8989-release.lock'), 'expectedUid': 1000},
            {'path': '/run/user/1000/testloop-release-switch.lock', 'expectedUid': 1000, 'create': True},
        ],
    }


def helper_sources():
    """Locate canonical helper files either alongside this script or in the repo tree."""
    here = Path(__file__).resolve().parent
    sources = {}
    for name in HELPER_FILES:
        candidates = [here / name]
        if name == 'worker-release-switch.py':
            candidates.append(here / 'site-99-55' / name)
        elif name == 'check-worker-queue.mjs':
            candidates.append(here.parent.parent / 'scripts' / name)
        found = next((path for path in candidates if path.is_file() and not path.is_symlink()), None)
        if found is None:
            raise RuntimeError(f'HELPER_MISSING:{name}')
        sources[name] = found
    return sources


def worker_env(pid):
    fields = {}
    for item in (Path('/proc') / str(pid) / 'environ').read_bytes().split(b'\0'):
        key, _, value = item.partition(b'=')
        if key in (
            b'HAPPY_AUTOMATION_SOURCE_SHA',
            b'HAPPY_CODEX_IDLE_SLEEP_MS',
            b'HAPPY_TASK_IDLE_SLEEP_MS',
            b'HAPPY_CONTROL_REMOTE_REFS_FILE',
        ):
            fields[key.decode()] = value.decode()
    return fields


def default_idle(environment):
    return all(environment.get(key) in (None, '1800000') for key in ('HAPPY_CODEX_IDLE_SLEEP_MS', 'HAPPY_TASK_IDLE_SLEEP_MS'))


def detect_agy_records(sessions_path, processes_dir=None):
    """Detect whether live session state contains any AGY ACP or stream-json records."""
    paths = []
    sessions_file = Path(sessions_path)
    if sessions_file.is_file():
        paths.append(sessions_file)
    if processes_dir:
        proc_path = Path(processes_dir)
        if proc_path.is_dir():
            paths.extend(sorted(proc_path.glob('*.json')))
    for path in paths:
        try:
            content = path.read_text()
        except FileNotFoundError as exc:
            raise RuntimeError('SESSION_INVENTORY_CHANGED') from exc
        compact = re.sub(r'\s+', '', content)
        if (
            '"agyAcpSessionId"' in compact
            or '"agyEngine":"acp"' in compact
            or '"agyEngine":"stream-json"' in compact
            or '"agyConversationId"' in compact
        ):
            return True
        try:
            parsed = json.loads(content)
        except ValueError:
            continue
        entries = list((parsed.get('sessions') or {}).values()) if isinstance(parsed, dict) and isinstance(parsed.get('sessions'), dict) else [parsed]
        for entry in entries:
            md = entry.get('metadata') if isinstance(entry, dict) else None
            if isinstance(md, dict) and (md.get('agyAcpSessionId') or md.get('agyConversationId') or md.get('agyEngine')):
                return True
    return False


def run_resume_probe(node_executable, probe_script, package_root, sessions_path, processes_dir=None):
    """Execute resume-compat-probe.mjs in an isolated temp output dir and return parsed report."""
    with tempfile.TemporaryDirectory(prefix='worker-resume-probe-') as tmp_dir:
        out_path = Path(tmp_dir) / 'probe.json'
        cmd = [str(node_executable), str(probe_script), str(package_root), str(sessions_path), str(out_path)]
        if processes_dir:
            cmd.extend(['--processes-dir', str(processes_dir)])
        cmd.append('--require-agy')
        # The parent still owns the probe copy after a child timeout or signal.
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=180,
                                env={**os.environ, 'TMPDIR': tmp_dir})
        try:
            data = json.loads(out_path.read_text())
        except Exception:
            data = {'ok': False, 'reason': 'PROBE_OUTPUT_UNREADABLE', 'stderr': result.stderr.strip()}
        data['exitCode'] = result.returncode
        if result.returncode:
            data['ok'] = False
        return data


def _verify_regular_file(path, error_code):
    p = Path(path)
    if p.is_symlink() or not p.is_file():
        raise RuntimeError(error_code)
    return p


def _read_target_manifest(release_dir, expected_manifest_sha):
    manifest_file = _verify_regular_file(release_dir / 'manifest.json', 'MANIFEST_CHANGED')
    data = manifest_file.read_bytes()
    if expected_manifest_sha is not None and hashlib.sha256(data).hexdigest() != expected_manifest_sha:
        raise RuntimeError('MANIFEST_CHANGED')
    try:
        manifest = json.loads(data)
    except ValueError as exc:
        raise RuntimeError('MANIFEST_INVALID') from exc
    require(isinstance(manifest, dict), 'MANIFEST_INVALID')
    return manifest


def _verify_release_manifest(release_dir, expected_sha, expected_manifest_sha=None):
    manifest_data = _read_target_manifest(release_dir, expected_manifest_sha)
    stack_file = _verify_regular_file(release_dir / 'stack-release.json', 'RELEASE_SOURCE_CHANGED')
    if manifest_data.get('sourceSHA') != expected_sha or read_json(stack_file).get('sourceSHA') != expected_sha:
        raise RuntimeError('RELEASE_SOURCE_CHANGED')
    files = manifest_data.get('files')
    require(isinstance(files, dict) and files, 'MANIFEST_INVALID')
    for required_rel in (CLI, 'packages/happy-cli/dist/index.mjs', WORKER, m.WORKER_MAIN, REST):
        require(required_rel in files, 'MANIFEST_MISSING_ENTRYPOINT')
    resolved_root = release_dir.resolve()
    for rel, expected_hash in files.items():
        rel_path = Path(rel)
        if not rel or rel_path.is_absolute() or '..' in rel_path.parts or not SHA256_RE.fullmatch(str(expected_hash)):
            raise RuntimeError('UNSAFE_ARTIFACT_PATH')
        candidate = release_dir / rel_path
        if candidate.is_symlink():
            raise RuntimeError('CANDIDATE_CHANGED')
        resolved = candidate.resolve()
        if resolved == resolved_root or not resolved.is_relative_to(resolved_root) or not resolved.is_file():
            raise RuntimeError('CANDIDATE_CHANGED')
        if m.sha(resolved) != expected_hash:
            raise RuntimeError('CANDIDATE_CHANGED')
    m.verify_runtime_dependencies(resolved_root, files)
    return manifest_data


def _verify_remote_git(git_cfg, stages, runner=subprocess.run):
    repo = str(git_cfg['repo'])
    remote = str(git_cfg['remote'])
    branch = str(git_cfg['branch'])
    expected_url = str(git_cfg['expectedRemoteUrl'])
    base_cmd = ['/usr/bin/git', '-C', repo]

    def git_out(args, err_code, extra_env=None):
        run_kw = dict(stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
        if extra_env:
            run_kw['env'] = {**os.environ, **extra_env}
        proc = runner(base_cmd + args, **run_kw)
        if proc.returncode != 0:
            raise RuntimeError(err_code)
        return proc.stdout.strip()

    actual_url = git_out(['remote', 'get-url', '--push', remote], 'UNEXPECTED_FORK_REMOTE')
    require(actual_url == expected_url, 'UNEXPECTED_FORK_REMOTE')
    ls_args = ['ls-remote', '--exit-code', remote, f'refs/heads/{branch}']
    try:
        tip_line = git_out(ls_args, 'REMOTE_REF_UNAVAILABLE')
    except (RuntimeError, subprocess.TimeoutExpired):
        if not expected_url.startswith('git@github.com:'):
            raise
        tip_line = git_out(
            ls_args,
            'REMOTE_REF_UNAVAILABLE',
            extra_env={'GIT_SSH_COMMAND': '/usr/bin/ssh -o BatchMode=yes -o Hostname=ssh.github.com -p 443 -o ConnectTimeout=15'},
        )
    parts = tip_line.split()
    require(len(parts) >= 2 and COMMIT_RE.fullmatch(parts[0]), 'REMOTE_REF_UNAVAILABLE')
    remote_tip = parts[0]
    git_out(['cat-file', '-e', f'{remote_tip}^{{commit}}'], 'REMOTE_TIP_NOT_FETCHED')

    for stage in stages:
        target_sha = stage['target']['sourceSHA']
        git_out(['merge-base', '--is-ancestor', target_sha, remote_tip], 'TARGET_NOT_REACHABLE_FROM_REMOTE_MAIN')
    if len(stages) == 2:
        git_out(
            ['merge-base', '--is-ancestor', stages[0]['target']['sourceSHA'], stages[1]['target']['sourceSHA']],
            'STAGE_A_NOT_ANCESTOR_OF_STAGE_B',
        )
    return remote_tip


def verify_manifest(manifest, *, machine_id, probe_script, node_executable, sessions_path=None,
                    processes_dir=None, existing_dropins=None, git_runner=subprocess.run):
    """Verify full Worker release manifest: paths, Stage A/B bindings, git ancestry, hashes, AGY probe, drop-ins."""
    issues = []
    stages_summary = []
    remote_tip = None

    def record_issue(code):
        if code not in issues:
            issues.append(code)

    if not isinstance(manifest, dict) or manifest.get('schemaVersion') != 1:
        return {'verdict': 'blocked', 'requestId': None, 'machineID': machine_id, 'remoteTip': None, 'stages': [], 'issues': ['MANIFEST_SCHEMA_INVALID']}

    request_id = manifest.get('requestId')
    if not isinstance(request_id, str) or not ID_RE.fullmatch(request_id):
        record_issue('INVALID_REQUEST_ID')
    if manifest.get('machineID') != machine_id:
        record_issue('MAINTENANCE_HOST_MISMATCH')
    if manifest.get('allowedReleaseRoot') != str(m.ALLOWED_RELEASE_ROOT):
        record_issue('UNSAFE_RELEASE_ROOT')

    git_cfg = manifest.get('git')
    if not isinstance(git_cfg, dict) or not all(isinstance(git_cfg.get(k), str) and git_cfg.get(k) for k in ('repo', 'remote', 'branch', 'expectedRemoteUrl')):
        record_issue('GIT_CONFIG_INVALID')

    stages = manifest.get('stages')
    if not isinstance(stages, list) or not (1 <= len(stages) <= 2):
        record_issue('STAGES_INVALID')
        stages = []

    if len(stages) == 2:
        roles = [s.get('role') for s in stages if isinstance(s, dict)]
        if roles != ['establish-compat-baseline', 'final-target']:
            record_issue('STAGE_ROLES_INVALID')

    seen_stage_ids = set()
    seen_units = set()
    seen_targets = set()
    dropins = list(existing_dropins) if existing_dropins is not None else None
    agy_needed = None
    if sessions_path is not None and Path(sessions_path).exists():
        try:
            agy_needed = detect_agy_records(sessions_path, processes_dir)
        except RuntimeError as exc:
            record_issue(str(exc))

    for idx, stage in enumerate(stages):
        if not isinstance(stage, dict):
            record_issue(f'STAGE_INVALID:{idx}')
            continue
        stage_id = stage.get('stageId')
        unit_base = stage.get('unitBase')
        role = stage.get('role')
        if not isinstance(stage_id, str) or not STAGE_ID_RE.fullmatch(stage_id) or stage_id in seen_stage_ids:
            record_issue(f'INVALID_STAGE_ID:{stage_id}')
        seen_stage_ids.add(stage_id)
        if not isinstance(unit_base, str) or not UNIT_BASE_RE.fullmatch(unit_base) or unit_base in seen_units:
            record_issue(f'INVALID_UNIT_BASE:{unit_base}')
        seen_units.add(unit_base)
        if role not in ('establish-compat-baseline', 'final-target', 'direct'):
            record_issue(f'INVALID_STAGE_ROLE:{stage_id}')

        baseline = stage.get('baseline') or {}
        target = stage.get('target') or {}
        for side_name, side in (('baseline', baseline), ('target', target)):
            if not COMMIT_RE.fullmatch(str(side.get('sourceSHA', ''))):
                record_issue(f'INVALID_SOURCE_SHA:{stage_id}:{side_name}')
        if not SHA256_RE.fullmatch(str(target.get('manifestSHA256', ''))):
            record_issue(f'INVALID_MANIFEST_SHA:{stage_id}')

        try:
            base_dir = m.verify_release_directory(baseline.get('release', ''))
            cli_dir = m.verify_release_directory(baseline.get('globalCliRelease', ''))
            target_dir = m.verify_release_directory(target.get('release', ''))
        except RuntimeError as exc:
            record_issue(str(exc))
            continue

        if base_dir == target_dir or str(target_dir) in seen_targets:
            record_issue('STAGE_CHAIN_DUPLICATE_TARGET')
        seen_targets.add(str(target_dir))

        if not COMMIT_RE.fullmatch(str(baseline.get('globalCliSourceSHA', ''))):
            record_issue(f'INVALID_GLOBAL_CLI_SHA:{stage_id}')

        try:
            _verify_release_manifest(target_dir, target['sourceSHA'], target['manifestSHA256'])
        except RuntimeError as exc:
            record_issue(str(exc))

        try:
            old_stack = read_json(_verify_regular_file(base_dir / 'stack-release.json', 'OLD_RELEASE_SOURCE_CHANGED'))
            require(old_stack.get('sourceSHA') == baseline.get('sourceSHA'), 'OLD_RELEASE_SOURCE_CHANGED')
            old_manifest = read_json(_verify_regular_file(base_dir / 'manifest.json', 'OLD_READER_CHANGED'))
            require(m.sha(_verify_regular_file(base_dir / REST, 'OLD_READER_CHANGED')) == old_manifest.get('files', {}).get(REST), 'OLD_READER_CHANGED')
        except RuntimeError as exc:
            record_issue(str(exc))

        try:
            cli_stack = read_json(_verify_regular_file(cli_dir / 'stack-release.json', 'OLD_GLOBAL_SOURCE_CHANGED'))
            require(cli_stack.get('sourceSHA') == baseline.get('globalCliSourceSHA'), 'OLD_GLOBAL_SOURCE_CHANGED')
            cli_manifest = read_json(_verify_regular_file(cli_dir / 'manifest.json', 'OLD_GLOBAL_HASH_CHANGED'))
            require(m.sha(_verify_regular_file(cli_dir / CLI, 'OLD_GLOBAL_HASH_CHANGED')) == cli_manifest.get('files', {}).get(CLI), 'OLD_GLOBAL_HASH_CHANGED')
        except RuntimeError as exc:
            record_issue(str(exc))

        try:
            old_pins = _verify_regular_file(base_dir / 'remote-refs.json', 'REMOTE_PINS_CHANGED')
            new_pins = _verify_regular_file(target_dir / 'remote-refs.json', 'UNSAFE_PINS')
            if new_pins.stat().st_mode & 0o077:
                raise RuntimeError('UNSAFE_PINS')
            if stage.get('allowRemoteRefsChange'):
                expected_pins_sha = stage.get('expectedRemoteRefsSHA256')
                require(SHA256_RE.fullmatch(str(expected_pins_sha or '')) and m.sha(new_pins) == expected_pins_sha, 'REMOTE_PINS_CHANGED')
            else:
                require(new_pins.read_bytes() == old_pins.read_bytes(), 'REMOTE_PINS_CHANGED')
        except RuntimeError as exc:
            record_issue(str(exc))

        dropin_preview = None
        if dropins is not None:
            try:
                dropin_preview = m.next_dropin_name(dropins, stage_id)
                dropins.append(dropin_preview)
            except RuntimeError as exc:
                record_issue(str(exc))

        probe_target = None
        probe_baseline = None
        # The replay probe imports candidate code. Never run it after a failed
        # preflight, including when a rejected stage becomes the next baseline.
        if agy_needed and not issues:
            probe_target = run_resume_probe(node_executable, probe_script, target_dir, sessions_path, processes_dir)
            if not probe_target.get('ok'):
                record_issue(f'TARGET_REPLAY_INCOMPATIBLE:{stage_id}')
            if role != 'establish-compat-baseline':
                probe_baseline = run_resume_probe(node_executable, probe_script, base_dir, sessions_path, processes_dir)
                if not probe_baseline.get('ok'):
                    record_issue(f'BASELINE_ROLLBACK_INCOMPATIBLE:{stage_id}')

        stages_summary.append({
            'stageId': stage_id,
            'unitBase': unit_base,
            'role': role,
            'baselineSHA': baseline.get('sourceSHA'),
            'targetSHA': target.get('sourceSHA'),
            'dropinPreview': dropin_preview,
            'targetReplayProbe': probe_target,
            'baselineReplayProbe': probe_baseline,
        })

    if len(stages) == 2 and all(isinstance(s, dict) for s in stages):
        a_target = stages[0].get('target') or {}
        b_base = stages[1].get('baseline') or {}
        if b_base.get('release') != a_target.get('release'):
            record_issue('STAGE_CHAIN_RELEASE_MISMATCH')
        if b_base.get('sourceSHA') != a_target.get('sourceSHA'):
            record_issue('STAGE_CHAIN_SHA_MISMATCH')
        if b_base.get('globalCliRelease') != a_target.get('release'):
            record_issue('STAGE_CHAIN_GLOBAL_CLI_MISMATCH')
        if b_base.get('globalCliSourceSHA') != a_target.get('sourceSHA'):
            record_issue('STAGE_CHAIN_GLOBAL_SHA_MISMATCH')

    if isinstance(git_cfg, dict) and stages and not any(i.startswith('INVALID_SOURCE_SHA') for i in issues):
        try:
            remote_tip = _verify_remote_git(git_cfg, stages, runner=git_runner)
        except RuntimeError as exc:
            record_issue(str(exc))

    return {
        'verdict': 'passed' if not issues else 'blocked',
        'requestId': request_id,
        'machineID': machine_id,
        'remoteTip': remote_tip,
        'agyRecordsDetected': agy_needed,
        'stages': stages_summary,
        'issues': issues,
    }


def _atomic_json(path, data, mode=0o600, uid=None, gid=None):
    if uid is None:
        uid = os.geteuid()
    if gid is None:
        gid = os.getegid()
    m.atomic(Path(path), (json.dumps(data, indent=2) + '\n').encode(), mode=mode, uid=uid, gid=gid)


def _sanitized_attempt(attempt_num, unit_name, report):
    if not report:
        return None
    phase = report.get('phase')
    if phase == 'worker-verified':
        verdict = 'passed'
    elif phase in ('original-worker-restored', 'rollback-complete'):
        verdict = 'rolled_back'
    elif phase in ('failed', 'preflight-failed', 'recovery-unconfirmed'):
        verdict = 'failed'
    else:
        verdict = 'running'
    return {
        'attempt': attempt_num,
        'unit': unit_name,
        'phase': phase,
        'verdict': verdict,
        'success': bool(report.get('success')),
        'rollback': report.get('rollback'),
        'failurePhase': report.get('failurePhase'),
        'error': report.get('error') or report.get('errorCode'),
        'recoveryError': report.get('recoveryError'),
        'worker': report.get('worker'),
        'restoredWorker': report.get('restoredWorker'),
        'globalCLI': report.get('globalCLI'),
        'dropin': report.get('dropin'),
    }


def _attempt_numbers(root):
    attempts_dir = root / 'attempts'
    if not attempts_dir.is_dir():
        return []
    nums = []
    for child in attempts_dir.iterdir():
        match = re.fullmatch(r'attempt-(\d+)', child.name)
        if match and child.is_dir():
            nums.append(int(match.group(1)))
    return sorted(nums)


def _unit_name_for_attempt(unit_base, attempt_num, rollback=False):
    base = unit_base if attempt_num == 1 else f'{unit_base}-a{attempt_num}'
    return base + ('-rollback' if rollback else '')


def review_recovery_points(root, keep, active, *, rotate=False, confirmed=None):
    """Read only the original maintenance tree. Never retire a release or queue here."""
    require(2 <= keep <= 99, 'INVALID_RECOVERY_KEEP')
    require(root.resolve(strict=True) == root and root.stat().st_uid == os.geteuid()
            and not root.stat().st_mode & 0o077, 'MAINTENANCE_HOST_MISMATCH')
    protected, verified = [], []

    def regular(path):
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and path.resolve(strict=True) == path
                and (not path.is_relative_to(root) or info.st_uid == os.geteuid()), 'RECOVERY_FILE_CHANGED')
        return path

    for attempt in root.glob('*/attempts/attempt-*'):
        key = str(attempt.relative_to(root))
        try:
            plan_file = regular(attempt / 'plan.json')
            plan = read_json(plan_file)
            require(plan.get('storageVersion') == 1 and plan['directory'] == str(attempt), 'LEGACY_ATTEMPT')
            before = regular(attempt / 'status.json')
            status = read_json(before)
            require(status['phase'] == 'worker-verified' and status['success'] is True
                    and status['rollback'] == 'not-needed' and not status['changedOriginalSessionPIDs'], 'NOT_VERIFIED')
            point = attempt / ('after-stop-' + str(int(plan['oldPID'])))
            receipt = read_json(regular(attempt / 'recovery-acceptance.json'))
            manifest = regular(point / 'manifest.json')
            require(receipt == dict(acceptance='passed', restore='passed', planSHA256=m.sha(plan_file),
                                    statusSHA256=m.sha(before), manifestSHA256=m.sha(manifest)), 'UNCONFIRMED_RESTORE')
            for name in ('release', 'rollbackRelease', 'oldGlobalRelease'):
                version = m.verify_release_directory(plan[name])
                require(version.resolve(strict=True) == version and version not in active
                        and (version / (CLI if name == 'oldGlobalRelease' else WORKER)).is_file(),
                        'ACTIVE_OR_UNKNOWN_VERSION')
                source = plan['sourceSHA'] if name == 'release' else read_json(regular(version / 'manifest.json'))['sourceSHA']
                require(re.fullmatch('[0-9a-f]{40}', source), 'UNKNOWN_VERSION')
                _verify_release_manifest(version, source)
            require(m.sha(regular(Path(plan['rollbackRelease']) / REST)) == plan['oldRestSHA256'], 'ROLLBACK_CHANGED')
            queue = Path(plan['queueDirectory'])
            require(re.fullmatch('[a-f0-9]{64}', queue.name), 'UNKNOWN_QUEUE')
            data = point / 'machines' / queue.name
            require(data.is_dir() and data.resolve() == data, 'UNKNOWN_SNAPSHOT')
            original = read_json(regular(point / 'queue-validation.json'))
            post = read_json(regular(attempt / 'queue-after.json'))
            require(original['readersAgree'] and post['readersAgree']
                    and len(original['taskBindings']) == post['retainedTasks']
                    and len(original['workspaceBindings']) == post['retainedWorkspaces'], 'QUEUE_NOT_VERIFIED')
            hashes = {}
            for file in data.rglob('*'):
                if not stat.S_ISDIR(file.lstat().st_mode):
                    hashes[str(file.relative_to(data))] = m.sha(regular(file))
            require(hashes and hashes == read_json(manifest) and m.sha(before) == receipt['statusSHA256'],
                    'SNAPSHOT_CHANGED')
            content = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
            if confirmed is not None:
                confirmed.add(key)
            verified.append((manifest.stat().st_mtime_ns, key, str(queue), content, plan['oldRestSHA256']))
        except (OSError, KeyError, TypeError, ValueError, RuntimeError, AttributeError):
            protected.append(key)

    groups, review = {}, []
    for _, key, scope, content, version in sorted(verified, reverse=True):
        copies, versions = groups.setdefault(scope, (set(), set()))
        if len(copies) >= keep and len(versions) >= keep and (rotate or content in copies):
            review.append(key)
        else:
            protected.append(key)
        copies.add(content)
        versions.add(version)
    return dict(keep=keep, protected=protected, review=review, deletedBytes=0)


def rotate_recovery_points(root, keep, live):
    """Called only with the maintenance locks. Never delete the source queue or keys."""
    original = live()
    # The newest switch must have a matching live process AND independent acceptance.
    # An unverified, newer attempt cannot age into permission to rotate.
    confirmed = set()
    review_recovery_points(root, keep, set(), confirmed=confirmed)
    latest = max(root.glob('*/attempts/attempt-*/status.json'), key=lambda p: p.lstat().st_mtime_ns, default=None)
    require(latest and str(latest.parent.relative_to(root)) in confirmed
            and time.time() - latest.stat().st_mtime >= 300, 'LATEST_SWITCH_UNCONFIRMED')
    current = read_json(latest.parent / 'plan.json')
    require(Path(current['release']) in original[2], 'WORKER_CHANGED')
    result = review_recovery_points(root, keep, original[2], rotate=True)
    for key in result['review']:
        attempt = root / key
        plan = read_json(attempt / 'plan.json')
        if plan['queueDirectory'] != current['queueDirectory']:
            continue
        point = attempt / ('after-stop-' + str(int(plan['oldPID'])))
        queue = Path(plan['queueDirectory'])
        data = point / 'machines' / queue.name
        require(data.resolve(strict=True) == data and queue not in data.parents
                and data not in queue.parents and not (attempt / 'retired.json').exists(), 'RECOVERY_CHANGED')
        for row in Path('/proc/self/mountinfo').read_text().splitlines():
            for field in row.split()[3:5]:
                path = Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), field))
                require(not path.is_relative_to(data), 'RECOVERY_MOUNT')
        held = subprocess.run(['lsof', '-nP', '-t', '+D', data], capture_output=True, timeout=60)
        require(held.returncode == 1 and not held.stdout and not held.stderr, 'RECOVERY_BUSY')
        files = read_json(point / 'manifest.json')
        require(all(not Path(name).is_absolute() and '..' not in Path(name).parts and
                    not set(Path(name).parts).intersection(QUEUE_EXCLUDES) for name in files), 'RECOVERY_CHANGED')
        expected = {name: (data / name).lstat() for name in files}
        require(key in review_recovery_points(root, keep, original[2], rotate=True)['review']
                and live() == original, 'RECOVERY_CHANGED')
        record = dict(state='retiring', at=time.time(), manifestSHA256=m.sha(point / 'manifest.json'), releasedBytes=0)
        _atomic_json(attempt / 'retired.json', record)
        for name, old in expected.items():
            path = Path(name)
            require(not path.is_absolute() and '..' not in path.parts and '.payload-key' not in path.parts,
                    'RECOVERY_CHANGED')
            fd = os.open(data, os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                for part in path.parts[:-1]:
                    child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                    os.close(fd)
                    fd = child
                info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and os.path.samestat(info, old)
                        and info.st_ctime_ns == old.st_ctime_ns and info.st_dev == data.stat().st_dev, 'RECOVERY_CHANGED')
                os.unlink(path.name, dir_fd=fd)
                record['releasedBytes'] += info.st_blocks * 512
            finally:
                os.close(fd)
        record['state'] = 'retired'
        _atomic_json(attempt / 'retired.json', record)
        result['deletedBytes'] += record['releasedBytes']
    return result


def _build_summary(root, pins, manifest):
    unit_base = pins['unitBase']
    attempts = []
    for num in _attempt_numbers(root):
        attempt_dir = root / 'attempts' / f'attempt-{num}'
        status_file = attempt_dir / 'status.json'
        preflight_file = attempt_dir / 'preflight.json'
        unit = _unit_name_for_attempt(unit_base, num) + '.service'
        if status_file.is_file():
            entry = _sanitized_attempt(num, unit, read_json(status_file))
            if preflight_file.is_file():
                entry['hasPreflight'] = True
            attempts.append(entry)
        elif preflight_file.is_file():
            attempts.append({
                'attempt': num,
                'unit': unit,
                'phase': 'preflight-passed',
                'verdict': 'preflight_passed',
                'success': False,
                'rollback': 'not-needed',
                'hasPreflight': True,
            })
    latest = attempts[-1] if attempts else None
    return {
        'version': 1,
        'requestId': manifest.get('requestId'),
        'stageId': pins['stageId'],
        'unitBase': unit_base,
        'latestAttempt': latest['attempt'] if latest else 0,
        'verdict': latest['verdict'] if latest else 'installed',
        'attempts': attempts,
    }


def _sync_summary(root, pins, manifest):
    summary = _build_summary(root, pins, manifest)
    uid = os.geteuid()
    gid = os.getegid()
    _atomic_json(root / 'summary.json', summary, mode=0o644 if uid == 0 else 0o600, uid=uid, gid=gid)
    public_path = manifest.get('publicStatusPath')
    if public_path:
        p = Path(public_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        _atomic_json(p, summary, mode=0o644, uid=uid, gid=gid)
    return summary


def install_stage(manifest_path, stage_id, dest_dir, *, retry=False, env=None, verify_kw=None):
    """Install verified maintenance package into dest_dir; --retry preserves all prior attempt records."""
    env = env or default_runtime_env()
    manifest_file = _verify_regular_file(manifest_path, 'MANIFEST_UNREADABLE')
    manifest_bytes = manifest_file.read_bytes()
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    manifest = json.loads(manifest_bytes)
    stage = next((s for s in manifest.get('stages', []) if isinstance(s, dict) and s.get('stageId') == stage_id), None)
    require(stage is not None, f'UNKNOWN_STAGE:{stage_id}')

    machine_id = Path(env['machineIdFile']).read_text().strip()
    existing_dropins = [str(p) for p in sorted(Path(env['dropinDir']).glob('*.conf'))] if Path(env['dropinDir']).is_dir() else []
    verification = verify_manifest(
        manifest,
        machine_id=machine_id,
        probe_script=helper_sources()['resume-compat-probe.mjs'],
        node_executable=env['nodeExecutable'],
        sessions_path=env['profile'] / 'sessions.json',
        processes_dir=env['profile'] / 'sessions.json.processes',
        existing_dropins=existing_dropins,
        **(verify_kw or {}),
    )
    require(verification['verdict'] == 'passed', 'MANIFEST_VERIFICATION_FAILED:' + ','.join(verification['issues']))

    sources = helper_sources()
    helper_hashes = {}
    helper_bytes = {}
    for name, src in sources.items():
        data = src.read_bytes()
        helper_bytes[name] = data
        helper_hashes[name] = hashlib.sha256(data).hexdigest()

    dest = Path(dest_dir)
    os.umask(0o077)
    if retry:
        require(dest.is_dir() and not dest.is_symlink(), 'RETRY_DESTINATION_MISSING')
        pins_file = dest / 'package-pins.json'
        require(pins_file.is_file() and not pins_file.is_symlink(), 'RETRY_PINS_MISSING')
        old_pins = read_json(pins_file)
        require(old_pins.get('manifestSHA256') == manifest_sha and old_pins.get('stageId') == stage_id, 'RETRY_MANIFEST_MISMATCH')
        nums = _attempt_numbers(dest)
        if nums:
            latest_status = dest / 'attempts' / f'attempt-{nums[-1]}' / 'status.json'
            if latest_status.is_file():
                report = read_json(latest_status)
                require(
                    report.get('phase') in ('preflight-failed', 'original-worker-restored', 'rollback-complete'),
                    f'PRIOR_ATTEMPT_NOT_RETRYABLE:{report.get("phase")}',
                )
        for name, data in helper_bytes.items():
            dest_file = dest / name
            if dest_file.exists():
                require(not dest_file.is_symlink() and m.sha(dest_file) == helper_hashes[name], f'HELPER_MODIFIED:{name}')
            else:
                m.atomic(dest_file, data, mode=0o600, uid=os.geteuid(), gid=os.getegid())
    else:
        dest.mkdir(mode=0o700, exist_ok=False)
        (dest / 'attempts').mkdir(mode=0o700, exist_ok=False)
        for name, data in helper_bytes.items():
            m.atomic(dest / name, data, mode=0o600, uid=os.geteuid(), gid=os.getegid())
        m.atomic(dest / 'manifest.json', manifest_bytes, mode=0o600, uid=os.geteuid(), gid=os.getegid())
        pins = {
            'version': 1,
            'requestId': manifest['requestId'],
            'stageId': stage_id,
            'unitBase': stage['unitBase'],
            'manifestSHA256': manifest_sha,
            'helperSHA256': helper_hashes,
        }
        _atomic_json(dest / 'package-pins.json', pins, mode=0o600)

    pins = read_json(dest / 'package-pins.json')
    _sync_summary(dest, pins, manifest)
    return {'dest': str(dest), 'stageId': stage_id, 'manifestSHA256': manifest_sha, 'nextAttempt': (_attempt_numbers(dest)[-1] + 1) if (retry and _attempt_numbers(dest)) else 1}


class ReleaseTransaction(m.Switch):
    """Switch subclass adding cold queue backup, dual-reader validation, and AGY rollback probe."""

    def __init__(self, plan, *, env, queue_fn, dropin_sync_fn=None):
        super().__init__(plan)
        self.env = env
        self.gate = env.get("gate")
        self.queue_fn = queue_fn
        self.dropin_sync_fn = dropin_sync_fn

    def stop(self, expected_entry):
        if expected_entry != self.plan['oldEntry'] or self.plan.get('fencesQueueOnShutdown'):
            return super().stop(expected_entry)
        # The already running pre-upgrade binary cannot fence its last dispatch.
        # Hold the ledger read lock through that owner's exit. A prior commit is
        # still in flight and will be reconciled by ID from the cold snapshot.
        with (Path(self.plan['queueDirectory']) / '.queue-lock').open('rb') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            return super().stop(expected_entry)

    def changed_sessions(self):
        changed = super().changed_sessions()
        if not changed or not self.plan.get('activeTargets'):
            return changed
        # A confirmed cancellation can legitimately finish during the switch.
        # Never excuse PID reuse, a surviving group or an unrelated disappearance.
        groups = {p['pid']: p.get('processGroup') for p in self.baseline}
        leaders = {p['pid']: p['startTicks'] for p in self.baseline if p['pid'] == p.get('processGroup')}
        targets = [row for row in self.plan['activeTargets']
                   if row['processID'] in changed and leaders.get(row['processID']) == row['startTicks']]
        if not targets:
            return changed
        for attempt in range(4):
            status = self.queue_fn('compatibility', self.plan['queueDirectory'], self.plan)
            exited = set()
            for row in targets:
                if {k: v for k, v in row.items() if k != 'startTicks'} not in status['cancelled']:
                    continue
                try:
                    os.kill(-row['processID'], 0)
                except ProcessLookupError:
                    exited.add(row['processID'])
            remaining = [pid for pid in changed if groups[pid] not in exited or m.process(pid)]
            if not remaining or attempt == 3:
                if exited:
                    self.record('confirmed-cancel-exits', cancelledProcessGroups=sorted(exited))
                return remaining
            time.sleep(0.5)

    def cold_snapshot(self, name):
        if not self.installed and self.report['phase'] == 'recovering-original-worker':
            return
        attempts = 20
        for attempt in range(1, attempts + 1):
            sample = f'{name}-sample-{attempt}'
            try:
                self.cold_snapshot_once(sample)
            except (RuntimeError, BlockingIOError) as error:
                if isinstance(error, BlockingIOError) and error.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                    cause = 'COLD_QUEUE_LOCK_BUSY'
                elif str(error) in ('SNAPSHOT_SOURCE_NOT_QUIESCENT', 'COLD_BACKUP_MISMATCH'):
                    cause = str(error)
                else:
                    raise
                if attempt == attempts:
                    raise
                self.record('resampling-stopped-ledger', coldSampleAttempt=attempt, coldSampleError=cause)
                time.sleep(0.25)
                continue
            (self.root / sample).rename(self.root / name)
            m.sync(self.root)
            return

    def cold_snapshot_once(self, name):
        ledger = Path(self.plan['queueDirectory'])
        dest = self.root / name
        dest.mkdir(mode=0o700)
        (dest / 'machines').mkdir(mode=0o700)
        target = dest / 'machines' / ledger.name
        exclude = shutil.ignore_patterns(*QUEUE_EXCLUDES)
        with (ledger / '.queue-lock').open('rb') as lock_fd:
            fcntl.flock(lock_fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            check_queue_capacity(ledger, self.root, 1 if self.installed else 2)
            original = m.snapshot_inventory(ledger, ledger)
            shutil.copytree(ledger, target, symlinks=True, ignore=exclude)
            if m.snapshot_inventory(ledger, ledger) != original:
                raise RuntimeError('SNAPSHOT_SOURCE_NOT_QUIESCENT')
            hashes = {}
            for path in target.rglob('*'):
                require(not path.is_symlink(), 'UNSAFE_SNAPSHOT_SYMLINK')
                if path.is_file():
                    relative = path.relative_to(target)
                    value = m.sha(path)
                    require(value == m.sha(ledger / relative), 'COLD_BACKUP_MISMATCH')
                    hashes[str(relative)] = value
                    with path.open('rb') as fd:
                        os.fsync(fd.fileno())
            proof = self.queue_fn('cold-baseline', ledger, self.plan)
        require(proof['readersAgree'], 'QUEUE_COMPATIBILITY_UNCONFIRMED')
        _atomic_json(dest / 'manifest.json', hashes, mode=0o600)
        _atomic_json(dest / 'queue-validation.json', proof, mode=0o600)
        m.sync(dest)
        m.sync(self.root)
        self.record(
            'cold-queue-verified',
            coldBackupFiles=len(hashes),
            taskBindings=len(proof['taskBindings']),
            workspaceBindings=len(proof['workspaceBindings']),
        )

    def queue_rollback_guard(self):
        profile = Path(self.env['profile'])
        sessions_path = profile / 'sessions.json'
        processes_dir = profile / 'sessions.json.processes'
        if detect_agy_records(sessions_path, processes_dir):
            probe = run_resume_probe(
                self.env['nodeExecutable'],
                self.plan['probeScript'],
                self.plan['rollbackRelease'],
                sessions_path,
                processes_dir,
            )
            require(probe.get('ok'), 'ACP_RECORDS_REQUIRE_COMPATIBLE_WORKER')
        if self.gate:
            _verify_release_manifest(Path(self.plan['rollbackRelease']), self.plan['rollbackSHA'],
                                     self.plan['rollbackManifestSHA256'])
        require(m.sha(self.plan['oldRestPath']) == self.plan['oldRestSHA256'], 'OLD_READER_CHANGED')
        self.queue_fn('compatibility', self.plan['queueDirectory'], self.plan)


class ReleaseController:
    """Coordinate --check / --launch / --activate / --rollback / --status over an installed dir."""

    def __init__(self, root, *, env=None, run_as_dev=None, verify_kw=None):
        self.root = Path(root)
        self.env = env or default_runtime_env()
        self.run_as_dev = run_as_dev or self._default_run_as_dev
        self.verify_kw = verify_kw or {}

    def _default_run_as_dev(self, cmd, stdin_bytes=None, timeout=40):
        if self.env.get('userMode'):
            return subprocess.run(cmd, input=stdin_bytes, capture_output=True, timeout=timeout)
        # Installed probes live under a root-only directory beside the cold backup.
        # Pass only the pinned, self-contained public module source to Node. Keep
        # argv[2:] and stdin intact for the retention and handoff protocols.
        if len(cmd) >= 2 and cmd[0] == self.env['nodeExecutable'] and Path(cmd[1]) in (
            self.root / 'check-worker-queue.mjs', self.root / 'queue-check.mjs',
        ):
            probe = _verify_regular_file(Path(cmd[1]), 'HELPER_CHANGED')
            cmd = [cmd[0], '--input-type=module', '--eval', probe.read_text(), '--', probe.name, *cmd[2:]]
        full = ['/usr/sbin/runuser', '-u', self.env.get('user', 'dev'), '--', *[str(x) for x in cmd]]
        return subprocess.run(full, input=stdin_bytes, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)

    def _load_installed(self, stage_id):
        manifest = read_json(_verify_regular_file(self.root / 'manifest.json', 'MANIFEST_UNREADABLE'))
        pins = read_json(_verify_regular_file(self.root / 'package-pins.json', 'PINS_UNREADABLE'))
        require(pins.get('stageId') == stage_id, 'STAGE_ID_MISMATCH')
        require(m.sha(self.root / 'manifest.json') == pins['manifestSHA256'], 'MANIFEST_CHANGED')
        for name, expected_hash in pins['helperSHA256'].items():
            require(m.sha(_verify_regular_file(self.root / name, f'HELPER_CHANGED:{name}')) == expected_hash, f'HELPER_CHANGED:{name}')
        stage = next((s for s in manifest['stages'] if s['stageId'] == stage_id), None)
        require(stage is not None, f'UNKNOWN_STAGE:{stage_id}')
        return manifest, pins, stage

    def _resolve_attempt(self, requested, *, for_launch=False, for_rollback=False):
        nums = _attempt_numbers(self.root)
        if requested is not None:
            return requested
        if for_rollback:
            for num in reversed(nums):
                status = self.root / 'attempts' / f'attempt-{num}' / 'status.json'
                if status.is_file():
                    phase = read_json(status).get('phase')
                    if phase == 'worker-verified' or (self.env.get('userMode') and phase == 'rollback-complete'):
                        return num
            raise RuntimeError('ROLLBACK_NOT_OWNED')
        if for_launch:
            require(nums, 'PREFLIGHT_REQUIRED')
            return nums[-1]
        if not nums:
            return 1
        latest = nums[-1]
        if (self.root / 'attempts' / f'attempt-{latest}' / 'status.json').is_file():
            return latest + 1
        return latest

    def _acquire_locks(self, stack, manifest):
        env_locks = self.env['locks']
        locks = manifest.get('locks') or env_locks
        if self.env.get('userMode'):
            def normalize(items):
                return [(item['path'], item.get('expectedUid', self.env.get('uid', 1000))) for item in items]
            require(normalize(locks) == normalize(env_locks), 'RELEASE_LOCK_CHANGED')
            sock = self.env.get('socket')
            self.env['gate'] = worker_gate(stack, sock) if sock and sock != SOCKET else worker_gate(stack)
            locks = env_locks[1:]
        allowed_create = {str(item['path']) for item in env_locks if item.get('create')}
        euid = os.geteuid()
        for item in locks:
            lock_path = Path(item['path'])
            expected_uid = item.get('expectedUid', self.env.get('uid', 1000))
            allow_create = (
                (str(lock_path) in allowed_create or str(lock_path) == '/run/user/1000/testloop-release-switch.lock')
                and not (euid == 0 and expected_uid != 0)
            )
            create = os.O_CREAT if allow_create else 0
            fd = os.open(lock_path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | create, 0o600)
            file_obj = stack.enter_context(os.fdopen(fd, 'rb'))
            info = os.fstat(file_obj.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == expected_uid and info.st_nlink == 1, 'RELEASE_LOCK_CHANGED')
            fcntl.flock(file_obj, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def _verify_cli_link(self, entry):
        global_cli = Path(self.env['globalCli'])
        expected_uid = self.env.get('uid', 1000) if os.geteuid() == 0 else os.geteuid()
        if self.env.get('globalCliMode') == 'preserve':
            require(
                global_cli.is_file() and not global_cli.is_symlink() and global_cli.lstat().st_uid == expected_uid,
                'GLOBAL_CLI_ENTRY_CHANGED',
            )
            return
        require(
            global_cli.is_symlink() and global_cli.lstat().st_uid == expected_uid and global_cli.resolve(strict=True) == entry.resolve(strict=True),
            'GLOBAL_CLI_ENTRY_CHANGED',
        )

    def _replace_cli_link(self, previous, entry):
        global_cli = Path(self.env['globalCli'])
        self._verify_cli_link(previous)
        if self.env.get('globalCliMode') == 'preserve':
            return
        expected_uid = self.env.get('uid', 1000)
        expected_gid = self.env.get('gid', expected_uid)
        tmp = global_cli.with_name(f'.happy-release-link-{os.getpid()}')
        os.symlink(entry, tmp)
        try:
            if os.geteuid() == 0:
                os.lchown(tmp, expected_uid, expected_gid)
            os.replace(tmp, global_cli)
            m.sync(global_cli.parent)
            self._verify_cli_link(entry)
        finally:
            if tmp.is_symlink():
                tmp.unlink()

    def _queue_call(self, action, directory, plan, *extra, stdin_bytes=None):
        cmd = [self.env['nodeExecutable'], str(self.root / 'queue-check.mjs'), action, str(directory), json.dumps({
            key: plan[key]
            for key in ('oldRestPath', 'candidateRestPath', 'queuePolicy', 'machineID', 'workerID', 'knownGlobalHolder', 'abandonedPreparations', 'sessionsProcessesDir')
        }), *extra]
        res = self.run_as_dev(cmd, stdin_bytes=stdin_bytes, timeout=40)
        if res.returncode != 0:
            err = res.stderr.decode(errors='replace')
            if action == 'handoff' and 'UNSAFE_PREPARATION_HANDOFF' in err:
                raise RuntimeError('UNSAFE_PREPARATION_HANDOFF')
            raise RuntimeError('QUEUE_VERIFICATION_COMMAND_FAILED')
        return json.loads(res.stdout.decode())

    def _verify_retention(self, plan, attempt_dir, stopped_pid, filename):
        proof = read_json(attempt_dir / f'after-stop-{stopped_pid}' / 'queue-validation.json')
        bindings = {k: proof[k] for k in ('taskBindings', 'workspaceBindings', 'cancelBindings')}
        encoded = base64.b64encode(json.dumps(bindings, separators=(',', ':')).encode())
        post = self._queue_call('retention', plan['queueDirectory'], plan, stdin_bytes=encoded)
        _atomic_json(attempt_dir / filename, post, mode=0o600)

    def _baseline_processes(self, state):
        pids = {x['pid'] for x in m.local(state['httpPort'], '/list').get('children', [])}
        worker = m.process(state['pid'])
        default_uid = self.env.get('uid', 1000) if os.geteuid() == 0 else os.geteuid()
        expected_uid = state.get('uid', default_uid)
        for path in Path('/proc').iterdir():
            if not path.name.isdigit() or int(path.name) == state['pid']:
                continue
            try:
                if path.stat().st_uid != expected_uid:
                    continue
                proc = m.process(int(path.name))
            except (FileNotFoundError, PermissionError):
                continue
            if proc and worker and proc['cgroup'] == worker['cgroup'] and (
                b'app-server' in proc['args']
                or b'--acp' in proc['args']
                or b'acp' in proc['args']
                or (b'--input-format' in proc['args'] and b'stream-json' in proc['args'])
                or any(arg.endswith(b'/packages/happy-cli/dist/index.mjs') for arg in proc['args'])
            ):
                pids.add(proc['pid'])
        return [{key: proc.get(key) for key in ('pid', 'startTicks', 'cgroup', 'processGroup')} for pid in sorted(pids) if (proc := m.process(pid))]

    def _make_plan(self, manifest, stage, attempt_dir, unit_name):
        machine_id = Path(self.env['machineIdFile']).read_text().strip()
        dropin_dir = Path(self.env['dropinDir'])
        existing_dropins = [str(p) for p in sorted(dropin_dir.glob('*.conf'))] if dropin_dir.is_dir() else []
        verification = verify_manifest(
            manifest,
            machine_id=machine_id,
            probe_script=self.root / 'resume-compat-probe.mjs',
            node_executable=self.env['nodeExecutable'],
            sessions_path=Path(self.env['profile']) / 'sessions.json',
            processes_dir=Path(self.env['profile']) / 'sessions.json.processes',
            existing_dropins=existing_dropins,
            **self.verify_kw,
        )
        require(verification['verdict'] == 'passed', ','.join(verification['issues']) or 'MANIFEST_VERIFICATION_FAILED')

        old_dir = Path(stage['baseline']['release'])
        old_cli_dir = Path(stage['baseline']['globalCliRelease'])
        new_dir = Path(stage['target']['release'])
        sha = stage['target']['sourceSHA']
        self._verify_cli_link(old_cli_dir / CLI)

        state = m.metadata()
        unit_props = m.unit()
        proc = m.process(int(unit_props['MainPID']))
        expected_send_sigkill = self.env.get('sendSIGKILL', 'no')
        boundary = dict(x.split('=', 1) for x in m.command(['systemctl', 'show', m.UNIT, '--all', '-p', 'SendSIGKILL', '-p', 'ExecStop', '-p', 'ExecStopPost']).splitlines() if '=' in x)
        require(boundary.get('SendSIGKILL') == expected_send_sigkill and not boundary.get('ExecStop') and not boundary.get('ExecStopPost'), 'STOP_BOUNDARY_CHANGED')
        require(proc and state and proc['pid'] == state['pid'] == int(m.LOCK.read_text()) and str(old_dir / WORKER).encode() in proc['args'] and proc['exe'] == self.env['nodeExecutable'], 'OLD_WORKER_CHANGED')
        require(default_idle(worker_env(proc['pid'])), 'LIVE_IDLE_THRESHOLD_CHANGED')

        config = read_json(m.CONFIG)
        reg = config['registration']
        require(config['happyHomeDirectory'] == str(self.env['profile']), 'WORKER_PROFILE_CHANGED')
        relay = read_json(Path(self.env['profile']) / 'access.key').get('serverUrl', config['relayURL']).rstrip('/')
        parsed = urllib.parse.urlsplit(relay)
        require(parsed.scheme == 'https' and parsed.hostname and not parsed.username and not parsed.password and not parsed.query and not parsed.fragment, 'UNSAFE_RELAY_BINDING')

        auth_res = self.run_as_dev([
            '/usr/bin/env',
            'HAPPY_HOME_DIR=' + str(self.env['profile']),
            'HAPPY_SERVER_URL=' + config['relayURL'],
            self.env['nodeExecutable'],
            str(new_dir / WORKER),
            '--preflight',
            '--expected-relay',
            relay,
        ], timeout=25)
        require(auth_res.returncode == 0, 'RELAY_PREFLIGHT_FAILED')
        auth = json.loads(auth_res.stdout.decode())
        require(auth.get('ok') and auth['data']['relayURL'] == relay and auth['data']['userID'] == reg['userID'] and auth['data']['machineID'] == reg['machineID'], 'RELAY_OWNER_OR_MACHINE_CHANGED')

        status = m.local(state['httpPort'], '/status')
        require(status.get('connected') and status.get('machineId') == reg['machineID'], 'WORKER_NOT_READY')

        unit_dropins = [Path(p) for p in unit_props['DropInPaths'].split() if p]
        dropin_name = m.next_dropin_name(unit_dropins, stage['stageId'])
        new_dropin = dropin_dir / dropin_name
        require(not os.path.lexists(new_dropin), 'DROPIN_ORDER_CONFLICT')

        pins_file = new_dir / 'remote-refs.json'
        override = '\n'.join([
            '[Service]',
            f'WorkingDirectory={new_dir}/packages/happy-cli',
            'ExecStart=',
            f'ExecStart={self.env["nodeExecutable"]} {new_dir / WORKER} --config {m.CONFIG}',
            f'Environment=HAPPY_AUTOMATION_SOURCE_SHA={sha}',
            f'Environment=HAPPY_CONTROL_REMOTE_REFS_FILE={pins_file}',
            '',
        ])
        gate = self.env.get('gate')
        if gate:
            require(new_dir.parent == m.ALLOWED_RELEASE_ROOT, 'INVALID_RELEASE')
            _verify_release_manifest(old_dir, stage['baseline']['sourceSHA'])
            require(stage.get('configChange', 'none') == 'none', 'SYSTEM_CONFIG_CHANGE_REFUSED')
            override = '# managed-user-release-v1\n' + override
            gate('validate', dropin_name, new_dir.name, sha, hashlib.sha256(override.encode()).hexdigest())
            hashes = gate('hashes')
        config_bytes = m.CONFIG.read_bytes()
        for filename in ('before-worker.json', 'candidate-worker.json'):
            m.atomic(attempt_dir / filename, config_bytes, mode=0o600, uid=os.geteuid(), gid=os.getegid())
        m.atomic(attempt_dir / 'candidate-release.conf', override.encode(), mode=0o600, uid=os.geteuid(), gid=os.getegid())

        before_res = self.run_as_dev([
            self.env['nodeExecutable'],
            str(self.root / 'check-worker-queue.mjs'),
            '--config',
            str(m.CONFIG),
            '--runtime',
            str(old_dir),
        ], timeout=25)
        require(before_res.returncode == 0, 'QUEUE_CHECK_FAILED')
        before = json.loads(before_res.stdout.decode())
        require(len(before['globalHolders']) == 0, 'UNEXPLAINED_MACHINE_EXCLUSIVE')

        live_sessions = {child.get('happySessionId') for child in m.local(state['httpPort'], '/list').get('children', [])}

        def abandoned_preparation(row):
            if row['state'] != 'preparing' or row['dispatched'] or row.get('reason') != 'session_resuming':
                return False
            pid = row.get('processID')
            if not isinstance(pid, int) or pid <= 0:
                return False
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                pass
            else:
                return False
            return row['sessionID'] not in live_sessions

        abandoned = [row for row in before['uncertain'] if abandoned_preparation(row)]
        policy = manifest.get('policy') or DEFAULT_POLICY
        # The actual eligibility check is under the machine ledger lock in queue-check.
        # A missing send ACK or a pending stop must survive the switch with its original ID.
        require(before['policy'] == policy and before['workerID'] == reg['id']
                and before['machineID'] == reg['machineID'], 'QUEUE_WORKER_BINDING_CHANGED')

        cfg_info = m.CONFIG.lstat()
        fragment = m.command(['systemctl', 'show', m.UNIT, '-p', 'FragmentPath', '--value'])
        new_manifest = _read_target_manifest(new_dir, stage['target']['manifestSHA256'])
        queue_dir = Path(self.env['queueBaseDir']) / hashlib.sha256(reg['machineID'].encode()).hexdigest()
        check_queue_capacity(queue_dir, attempt_dir, 2)
        plan = {
            'storageVersion': 1,
            'directory': str(attempt_dir),
            'release': str(new_dir),
            'rollbackRelease': str(old_dir),
            'rollbackSHA': stage['baseline']['sourceSHA'],
            'rollbackManifestSHA256': m.sha(old_dir / 'manifest.json'),
            'oldGlobalRelease': str(old_cli_dir),
            'supervisorUnit': unit_name,
            'dropin': str(new_dropin),
            'sourceSHA': sha,
            'oldPID': proc['pid'],
            'fencesQueueOnShutdown': status.get('fencesQueueOnShutdown') is True,
            'oldStartTicks': proc['startTicks'],
            'oldInvocationID': unit_props['InvocationID'],
            'oldEntry': str(old_dir / WORKER),
            'newEntry': str(new_dir / WORKER),
            'oldCliEntry': str(old_cli_dir / CLI),
            'newCliEntry': str(new_dir / CLI),
            'nodeExecutable': self.env['nodeExecutable'],
            'workerUser': self.env.get('user', 'dev'),
            'workerUID': self.env.get('uid', 1000),
            'machineID': reg['machineID'],
            'workerID': reg['id'],
            'queuePolicy': policy,
            'knownGlobalHolder': None,
            'queueDirectory': str(queue_dir),
            'sessionsProcessesDir': str(Path(self.env['profile']) / 'sessions.json.processes'),
            'probeScript': str(self.root / 'resume-compat-probe.mjs'),
            'oldRestPath': str(old_dir / REST),
            'oldRestSHA256': m.sha(old_dir / REST),
            'candidateRestPath': str(new_dir / REST),
            'unitFragment': fragment,
            'unitSHA256': m.sha(fragment),
            'fileHashes': new_manifest['files'],
            'configChange': stage.get('configChange', 'none'),
            'configUID': cfg_info.st_uid,
            'configGID': cfg_info.st_gid,
            'configMode': stat.S_IMODE(cfg_info.st_mode),
            'oldConfigSHA256': m.sha(m.CONFIG),
            'candidateConfigSHA256': m.sha(attempt_dir / 'candidate-worker.json'),
            'dropinSHA256': m.sha(attempt_dir / 'candidate-release.conf'),
            'candidateProjects': reg['projects'],
            'priorDropIns': [{'path': str(p), 'sha256': hashes[str(p)] if gate else m.sha(p)} for p in unit_dropins],
            'abandonedPreparations': [{'taskID': row['taskID'], 'sessionID': row['sessionID'], 'processID': row['processID']} for row in abandoned],
        }
        probe_switch = ReleaseTransaction(plan, env=self.env, queue_fn=self._queue_call)
        probe_switch.candidate_files()
        probe_switch.verify_base()
        probe_switch.config_metadata()
        probe_switch.effective_entry(plan['oldEntry'])
        before['handoff'] = self._queue_call('handoff', plan['queueDirectory'], plan, str(proc['pid']))
        plan['activeTargets'] = before['handoff'].get('active', [])
        before['memory'] = {
            line.split(':')[0]: line.split(':')[1].strip()
            for line in Path('/proc/meminfo').read_text().splitlines()
            if line.startswith(('MemAvailable:', 'SwapFree:'))
        }
        _atomic_json(attempt_dir / 'queue-before.json', before, mode=0o600)
        return plan, state

    @staticmethod
    def _preflight_identity(plan):
        return {key: plan[key] for key in ('rollbackManifestSHA256', 'priorDropIns', 'oldPID', 'oldStartTicks', 'oldInvocationID', 'oldConfigSHA256', 'dropinSHA256', 'fileHashes', 'knownGlobalHolder', 'abandonedPreparations')}

    def check(self, stage_id, attempt=None):
        manifest, pins, stage = self._load_installed(stage_id)
        attempt_num = self._resolve_attempt(attempt)
        for prev in range(1, attempt_num):
            prev_status = self.root / 'attempts' / f'attempt-{prev}' / 'status.json'
            require(prev_status.is_file(), f'PRIOR_ATTEMPT_INCOMPLETE:{prev}')
            prev_phase = read_json(prev_status).get('phase')
            require(prev_phase in ('preflight-failed', 'original-worker-restored', 'rollback-complete'), f'PRIOR_ATTEMPT_NOT_RETRYABLE:{prev_phase}')
        attempt_dir = self.root / 'attempts' / f'attempt-{attempt_num}'
        require(not (attempt_dir / 'status.json').exists(), 'ATTEMPT_ALREADY_STARTED_USE_RETRY')
        attempt_dir.mkdir(mode=0o700, exist_ok=True)
        unit_name = _unit_name_for_attempt(stage['unitBase'], attempt_num) + '.service'
        with ExitStack() as stack:
            self._acquire_locks(stack, manifest)
            plan, state = self._make_plan(manifest, stage, attempt_dir, unit_name)
        _atomic_json(attempt_dir / 'preflight.json', self._preflight_identity(plan), mode=0o600)
        _sync_summary(self.root, pins, manifest)
        return {
            'stageId': stage_id,
            'attempt': attempt_num,
            'unit': unit_name,
            'dropin': plan['dropin'],
            'oldPID': plan['oldPID'],
            'source': plan['sourceSHA'],
            'protectedProcesses': len(self._baseline_processes(state)),
            'checkedFiles': len(plan['fileHashes']),
        }

    def launch(self, stage_id, attempt=None, *, rollback=False, runner=subprocess.run):
        manifest, pins, stage = self._load_installed(stage_id)
        attempt_num = self._resolve_attempt(attempt, for_launch=not rollback, for_rollback=rollback)
        attempt_dir = self.root / 'attempts' / f'attempt-{attempt_num}'
        if self.env.get('userMode') and (attempt_dir / 'status.json').is_file():
            phase = read_json(attempt_dir / 'status.json').get('phase')
            if not rollback or phase != 'worker-verified':
                return self.status(stage_id)
        if rollback:
            require(not (attempt_dir / 'retired.json').exists(), 'RELEASE_RETIRED')
            require(read_json(attempt_dir / 'status.json').get('phase') == 'worker-verified', 'ROLLBACK_NOT_OWNED')
        else:
            require((attempt_dir / 'preflight.json').is_file() and not (attempt_dir / 'status.json').exists(), 'PREFLIGHT_REQUIRED')
        unit_name = _unit_name_for_attempt(stage['unitBase'], attempt_num, rollback=rollback)
        mode_flag = '--rollback' if rollback else '--activate'
        runner([
            'systemd-run',
            *(['--user', '--no-ask-password', '--no-block', '--property=NoNewPrivileges=yes',
               '--property=UMask=0077'] if self.env.get('userMode') else []),
            f'--unit={unit_name}',
            '--property=Type=oneshot',
            '--property=KillMode=process',
            '--property=TimeoutStartSec=480',
            '/usr/bin/python3',
            '-I',
            str(self.root / 'worker-release.py'),
            mode_flag,
            '--stage',
            stage_id,
            '--attempt',
            str(attempt_num),
        ], check=True)
        return {'unit': f'{unit_name}.service', 'attempt': attempt_num, 'mode': mode_flag}

    def activate(self, stage_id, attempt=None):
        manifest, pins, stage = self._load_installed(stage_id)
        attempt_num = self._resolve_attempt(attempt, for_launch=True)
        attempt_dir = self.root / 'attempts' / f'attempt-{attempt_num}'
        require((attempt_dir / 'preflight.json').is_file() and not (attempt_dir / 'status.json').exists(), 'PREFLIGHT_REQUIRED')
        unit_name = _unit_name_for_attempt(stage['unitBase'], attempt_num) + '.service'

        interrupted = {'fired': False}

        def handle_signal(_sig, _frame):
            if not interrupted['fired']:
                interrupted['fired'] = True
                raise RuntimeError('MAINTENANCE_INTERRUPTED')

        stack = ExitStack()
        old_int = signal.signal(signal.SIGINT, handle_signal)
        old_term = signal.signal(signal.SIGTERM, handle_signal)
        try:
            switch = None
            plan = None
            try:
                self._acquire_locks(stack, manifest)
                deadline = time.monotonic() + 120
                while True:
                    try:
                        plan, state = self._make_plan(manifest, stage, attempt_dir, unit_name)
                        break
                    except RuntimeError as error:
                        if str(error) not in ('QUEUE_TRANSITION_PENDING', 'UNSAFE_PREPARATION_HANDOFF') or time.monotonic() >= deadline:
                            raise
                        time.sleep(2)
                require(self._preflight_identity(plan) == read_json(attempt_dir / 'preflight.json'), 'PREFLIGHT_IDENTITY_CHANGED')
                _atomic_json(attempt_dir / 'plan.json', plan, mode=0o600)
                switch = ReleaseTransaction(plan, env=self.env, queue_fn=self._queue_call)
                switch.status_sink = lambda _rep: _sync_summary(self.root, pins, manifest)
                switch.baseline = self._baseline_processes(state)
                require(switch.run(), 'SESSION_IDENTITY_CHANGED')
                self._verify_retention(plan, attempt_dir, plan['oldPID'], 'queue-after.json')
                current = m.process(switch.report['worker']['pid'])
                require(current and current['pid'] == int(m.LOCK.read_text()) and m.sha(m.CONFIG) == plan['oldConfigSHA256'], 'PROCESS_OR_CONFIG_CHANGED')
                live_env = worker_env(current['pid'])
                require(
                    live_env.get('HAPPY_AUTOMATION_SOURCE_SHA') == plan['sourceSHA']
                    and live_env.get('HAPPY_CONTROL_REMOTE_REFS_FILE') == str(Path(plan['release']) / 'remote-refs.json')
                    and default_idle(live_env),
                    'DEFAULT_IDLE_THRESHOLD_CHANGED',
                )
                self._replace_cli_link(Path(plan['oldCliEntry']), Path(plan['newCliEntry']))
                preserve_cli = self.env.get('globalCliMode') == 'preserve'
                cli_record = {'globalCLI': str(self.env['globalCli']), 'globalCLIUnchanged': True} if preserve_cli else {'globalCLI': plan['newCliEntry']}
                switch.record(
                    'worker-verified',
                    installedDropinIdentity=switch.dropin_identity,
                    dropin=plan['dropin'],
                    idleThresholdMs=1800000,
                    **cli_record,
                )
                return _sync_summary(self.root, pins, manifest)
            except Exception as error:
                err_text = str(error)
                err_head = err_text.split(':', 1)[0]
                err_code = err_head if isinstance(error, RuntimeError) and re.fullmatch(r'[A-Z0-9_]+', err_head) else type(error).__name__
                if switch is None:
                    _atomic_json(attempt_dir / 'status.json', {
                        'version': 1,
                        'phase': 'preflight-failed',
                        'success': False,
                        'rollback': 'not-needed',
                        'error': err_code,
                    }, mode=0o600)
                    _sync_summary(self.root, pins, manifest)
                    raise
                switch.record('failed', failurePhase=switch.report['phase'], error=err_code)
                try:
                    global_cli = Path(self.env['globalCli'])
                    if plan is not None and global_cli.is_symlink() and global_cli.resolve(strict=True) == Path(plan['newCliEntry']).resolve(strict=True):
                        self._replace_cli_link(Path(plan['newCliEntry']), Path(plan['oldCliEntry']))
                    switch.recover()
                except Exception as recovery_error:
                    switch.record('recovery-unconfirmed', rollback='operator-required', recoveryError=str(recovery_error))
                raise
        finally:
            stack.close()
            signal.signal(signal.SIGINT, old_int)
            signal.signal(signal.SIGTERM, old_term)

    def rollback(self, stage_id, attempt=None):
        manifest, pins, stage = self._load_installed(stage_id)
        attempt_num = self._resolve_attempt(attempt, for_rollback=True)
        attempt_dir = self.root / 'attempts' / f'attempt-{attempt_num}'
        plan = read_json(attempt_dir / 'plan.json')
        result = read_json(attempt_dir / 'status.json')
        require(result.get('phase') == 'worker-verified', 'ROLLBACK_NOT_OWNED')

        with ExitStack() as stack:
            self._acquire_locks(stack, manifest)
            require(not (attempt_dir / 'retired.json').exists(), 'RELEASE_RETIRED')
            self._verify_cli_link(Path(plan['newCliEntry']))
            state = m.metadata()
            unit_props = m.unit()
            proc = m.process(state['pid'])
            require(proc and plan['newEntry'].encode() in proc['args'] and unit_props['MainPID'] == str(proc['pid']), 'ROLLBACK_WORKER_CHANGED')
            check_queue_capacity(Path(plan['queueDirectory']), attempt_dir, 1)
            # Rollback may be hours later. Start from the candidate's current jobs.
            handoff = self._queue_call('handoff', plan['queueDirectory'], plan, str(proc['pid']))
            plan['activeTargets'] = handoff.get('active', [])
            switch = ReleaseTransaction(plan, env=self.env, queue_fn=self._queue_call)
            switch.status_sink = lambda _rep: _sync_summary(self.root, pins, manifest)
            switch.owner = {'pid': proc['pid'], 'startTicks': proc['startTicks'], 'entry': plan['newEntry'], 'invocationID': unit_props['InvocationID']}
            switch.baseline = self._baseline_processes(state)
            switch.report = result
            switch.stop_attempted = True
            switch.installed = True
            switch.install_attempted = True
            switch.dropin_identity = result['installedDropinIdentity']
            switch.recover()
            require(switch.report['phase'] == 'original-worker-restored', 'ROLLBACK_NOT_CONFIRMED')
            self._replace_cli_link(Path(plan['newCliEntry']), Path(plan['oldCliEntry']))
            preserve_cli = self.env.get('globalCliMode') == 'preserve'
            cli_record = {'globalCLI': str(self.env['globalCli']), 'globalCLIUnchanged': True} if preserve_cli else {'globalCLI': plan['oldCliEntry']}
            try:
                self._verify_retention(plan, attempt_dir, proc['pid'], 'queue-after-rollback.json')
                require(not switch.report.get('changedOriginalSessionPIDs'), 'SESSION_IDENTITY_CHANGED')
            except Exception:
                switch.record('recovery-unconfirmed', rollback='operator-required', **cli_record)
                raise
            switch.record('rollback-complete', **cli_record)
            return _sync_summary(self.root, pins, manifest)

    def live(self):
        with ExitStack() as stack:
            self._acquire_locks(stack, {})
            unit = m.unit()
            pid = int(unit['MainPID'])
            proc = m.process(pid)
            state = m.metadata()
            expected_user = self.env.get('user', 'dev')
            expected_uid = self.env.get('uid', 1000)
            require(unit['ActiveState'] == 'active' and unit['User'] == expected_user and unit['KillMode'] == 'process'
                    and ('group' not in self.env or unit.get('Group', '') == self.env['group'])
                    and ('sendSIGKILL' not in self.env or unit.get('SendSIGKILL') == self.env['sendSIGKILL'])
                    and proc and proc['uid'] == expected_uid and state and state['pid'] == pid == int(m.LOCK.read_text())
                    and proc['exe'] == self.env['nodeExecutable'], 'WORKER_CHANGED')
            release = m.verify_release_directory(Path('/proc', str(pid), 'cwd').resolve().parents[1])
            require(str(release / WORKER).encode() in proc['args'], 'ENTRY_CHANGED')
            self._verify_cli_link(release / CLI)
            env = worker_env(pid)
            sha = env['HAPPY_AUTOMATION_SOURCE_SHA']
            require(COMMIT_RE.fullmatch(sha) and default_idle(env)
                    and env.get('HAPPY_CONTROL_REMOTE_REFS_FILE') == str(release / 'remote-refs.json'), 'ENV_CHANGED')
            files = _verify_release_manifest(release, sha)['files']
            status = m.local(state['httpPort'], '/status')
            require(status.get('connected') and status.get('machineId') == read_json(m.CONFIG)['registration']['machineID']
                    and m.unit()['InvocationID'] == unit['InvocationID'], 'WORKER_NOT_READY')
            global_cli = str(self.env['globalCli']) if self.env.get('globalCliMode') == 'preserve' else str(release / CLI)
            return dict(pid=pid, release=str(release), sourceSHA=sha, connected=True, checkedFiles=len(files),
                        globalCLI=global_cli, systemDropIns=len(self.env['gate']('hashes')))

    def status(self, stage_id=None):
        manifest = read_json(_verify_regular_file(self.root / 'manifest.json', 'MANIFEST_UNREADABLE'))
        pins = read_json(_verify_regular_file(self.root / 'package-pins.json', 'PINS_UNREADABLE'))
        if stage_id is not None:
            require(pins.get('stageId') == stage_id, 'STAGE_ID_MISMATCH')
        return _build_summary(self.root, pins, manifest)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Managed Happy Worker release verification and cutover CLI')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--verify-manifest', help='Read-only manifest verification for Stage A/B or direct releases')
    group.add_argument('--install', action='store_true', help='Install verified helpers & manifest into --dest')
    group.add_argument('--check', action='store_true', help='Run live preflight in installed --dest')
    group.add_argument('--launch', action='store_true', help='Submit independent systemd maintenance unit')
    group.add_argument('--activate', action='store_true', help='Internal unit entrypoint: execute switch & rollback')
    group.add_argument('--rollback-launch', action='store_true', help='Submit independent systemd rollback unit')
    group.add_argument('--rollback', action='store_true', help='Internal unit entrypoint: execute rollback')
    group.add_argument('--live', action='store_true', help='Check installed Worker, CLI and connection under release locks')
    group.add_argument('--status', action='store_true', help='Read sanitized status summary across attempts')
    group.add_argument('--recovery-apply', action='store_true', help='Rotate verified excess Worker queue snapshots under maintenance locks')
    group.add_argument('--recovery-plan', action='store_true', help='Preview only verified duplicate cold queue snapshots')
    parser.add_argument('--keep', type=int, default=2, help='Independent recovery points per queue (2..99)')

    parser.add_argument('--manifest', help='Release manifest JSON path (for --install)')
    parser.add_argument('--stage', help='Stage ID within manifest')
    parser.add_argument('--dest', help='Destination maintenance directory (defaults to current script dir)')
    parser.add_argument('--retry', action='store_true', help='Preserve prior attempt records when re-installing same stage')
    parser.add_argument('--attempt', type=int, help='Explicit attempt number')
    parser.add_argument('--sessions', help='Override sessions.json path for --verify-manifest')
    parser.add_argument('--processes-dir', help='Override sessions.json.processes directory for --verify-manifest')
    parser.add_argument('--existing-dropins', help='Directory of existing systemd drop-ins for --verify-manifest preview')
    args = parser.parse_args(argv)
    if (argv is None and os.geteuid() != 0 and (args.install or args.launch or args.rollback_launch)
            and not re.search(r'/dot-publish-[0-9]+\.service$', Path('/proc/self/cgroup').read_text())):
        queue = Path.home() / 'code/testLoop/scripts/dot-publish.py'
        os.execv(sys.executable, [sys.executable, '-IB', str(queue), 'worker', str(Path(__file__).resolve()), *sys.argv[1:]])

    env = default_runtime_env()
    if env.get('fromConfig'):
        m.configure(env)
    user_root = Path(env.get('userRoot', USER_ROOT))
    if args.recovery_plan or args.recovery_apply:
        require(os.geteuid() == 0, 'ROOT_REQUIRED')
        maintenance = Path(env['locks'][0]['path']).parent
        with ExitStack() as stack:
            try:
                ReleaseController(maintenance, env=env)._acquire_locks(stack, {})
            except BlockingIOError:
                print(json.dumps(dict(retained='RELEASE_LOCK_BUSY', deletedBytes=0)))
                return 0
            except FileNotFoundError as exc:
                if not (args.recovery_apply and is_missing_nonroot_lock(exc, env)):
                    raise
                print(json.dumps(dict(retained='USER_RUNTIME_LOCK_MISSING', deletedBytes=0)))
                return 0
            def live():
                unit = m.unit()
                pid = int(unit['MainPID'])
                proc = m.process(pid)
                require(unit['ActiveState'] == 'active' and proc and proc['uid'] == env.get('uid', 1000)
                        and m.LOCK.resolve(strict=True) == m.LOCK and m.LOCK.is_file()
                        and m.LOCK.stat().st_size < 32 and int(m.LOCK.read_text()) == pid, 'WORKER_CHANGED')
                require(float(Path('/proc/uptime').read_text().split()[0])
                        - int(proc['startTicks']) / os.sysconf('SC_CLK_TCK') >= 300, 'WORKER_NOT_STABLE')
                entries = [Path(os.fsdecode(arg)) for arg in proc['args'] if arg.endswith(('/' + WORKER).encode())]
                require(len(entries) == 1, 'WORKER_CHANGED')
                cli = Path(env['globalCli']).resolve(strict=True)
                entry = entries[0].resolve(strict=True)
                require(entry == entries[0] and cli == entry.parents[3] / CLI
                        and entry.parents[3] == Path('/proc', str(pid), 'cwd').resolve().parents[1], 'WORKER_CHANGED')
                return pid, proc['startTicks'], {entry.parents[3]}
            try:
                identity = live()
            except RuntimeError as exc:
                if not args.recovery_apply or str(exc) != 'WORKER_NOT_STABLE':
                    raise
                print(json.dumps(dict(retained=str(exc), deletedBytes=0)))
                return 0
            try:
                result = (rotate_recovery_points(maintenance, args.keep, live) if args.recovery_apply
                          else review_recovery_points(maintenance, args.keep, identity[2]))
            except RuntimeError as exc:
                if not args.recovery_apply or str(exc) != 'LATEST_SWITCH_UNCONFIRMED':
                    raise
                result = dict(retained=str(exc), deletedBytes=0)
            if args.recovery_apply and 'protected' in result:
                result['protected'] = len(result['protected'])
            require(live() == identity, 'WORKER_CHANGED')
        print(json.dumps(result, indent=None if args.recovery_apply else 2))
        return 0
    if args.verify_manifest:
        require(os.geteuid() != 0, 'DEV_USER_REQUIRED')
        os.environ.update(GIT_TERMINAL_PROMPT='0', GIT_SSH_COMMAND='/usr/bin/ssh -o BatchMode=yes -o ConnectTimeout=10')
        manifest_path = _verify_regular_file(args.verify_manifest, 'MANIFEST_UNREADABLE')
        manifest = read_json(manifest_path)
        machine_id = Path(env['machineIdFile']).read_text().strip()
        dropin_dir = Path(args.existing_dropins) if args.existing_dropins else Path(env['dropinDir'])
        existing = [str(p) for p in sorted(dropin_dir.glob('*.conf'))] if dropin_dir.is_dir() else []
        sessions = args.sessions or str(env['profile'] / 'sessions.json')
        processes_dir = args.processes_dir or str(env['profile'] / 'sessions.json.processes')
        result = verify_manifest(
            manifest,
            machine_id=machine_id,
            probe_script=helper_sources()['resume-compat-probe.mjs'],
            node_executable=env['nodeExecutable'],
            sessions_path=sessions,
            processes_dir=processes_dir,
            existing_dropins=existing,
        )
        print(json.dumps(result, indent=2))
        return 0 if result['verdict'] == 'passed' else 1

    if args.status:
        root = Path(args.dest) if args.dest else Path(__file__).resolve().parent
        print(json.dumps(ReleaseController(root, env=env).status(args.stage), indent=2))
        return 0
    user_manager(env)
    if args.live:
        print(json.dumps(ReleaseController(user_root, env=env).live(), indent=2))
        return 0
    require(args.stage and STAGE_ID_RE.fullmatch(args.stage), 'STAGE_REQUIRED')
    root = user_root / args.stage
    if args.dest:
        require(Path(args.dest) == root, 'MAINTENANCE_PATH_CHANGED')
    if args.install:
        user_root.mkdir(mode=0o700, exist_ok=True)
        require(user_root.resolve() == user_root and not user_root.stat().st_mode & 0o077, 'UNSAFE_USER_ROOT')
        args.dest = str(root)
        require(args.manifest and args.stage and args.dest, 'INSTALL_ARGS_REQUIRED')
        result = install_stage(args.manifest, args.stage, args.dest, retry=args.retry, env=env)
        print(json.dumps(result, indent=2))
        return 0

    require(root.resolve(strict=True) == root and root.lstat().st_uid == os.geteuid()
            and not (root.stat().st_mode & 0o077), 'MAINTENANCE_HOST_MISMATCH')
    require(Path(__file__).resolve() == root / 'worker-release.py', 'RUN_INSTALLED_PACKAGE')
    require(Path(env['machineIdFile']).read_text().strip() == read_json(root / 'manifest.json')['machineID'], 'MAINTENANCE_HOST_MISMATCH')
    require(args.stage, 'STAGE_REQUIRED')

    controller = ReleaseController(root, env=env)
    if args.check:
        print(json.dumps(controller.check(args.stage, args.attempt), indent=2))
    elif args.launch:
        print(json.dumps(controller.launch(args.stage, args.attempt), indent=2))
    elif args.activate:
        print(json.dumps(controller.activate(args.stage, args.attempt), indent=2))
    elif args.rollback_launch:
        print(json.dumps(controller.launch(args.stage, args.attempt, rollback=True), indent=2))
    elif args.rollback:
        print(json.dumps(controller.rollback(args.stage, args.attempt), indent=2))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
