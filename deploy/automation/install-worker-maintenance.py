#!/usr/bin/python3
"""Detect, install, update, and roll back the generic Happy Worker maintenance channel."""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import socket
import stat
import subprocess
import sys
import tempfile

INSTALL_DIR = Path('/usr/local/lib/happy-worker-maintenance')
GATE_DEST = INSTALL_DIR / 'gate.py'
CONFIG_DEST = INSTALL_DIR / 'config.json'
SYSTEMD_DIR = Path('/etc/systemd/system')
SOCKET_NAME = 'happy-worker-maintenance.socket'
SERVICE_NAME = 'happy-worker-maintenance@.service'
SOCKET_DEST = SYSTEMD_DIR / SOCKET_NAME
SERVICE_DEST = SYSTEMD_DIR / SERVICE_NAME
BACKUP_ROOT = Path('/var/lib/happy-automation-maintenance/.maintenance-channel-backups')
DEFAULT_UNIT = 'happy-automation-worker.service'
DEFAULT_WORKER_CONFIG = '/etc/happy-control/worker.json'
DEFAULT_WORKER_ENTRY = 'packages/happy-cli/bin/happy-control-worker.mjs'
DEFAULT_LOCK = '/var/lib/happy-automation-maintenance/.worker-release.lock'
DEFAULT_SOCKET = '/run/happy-worker-maintenance.sock'
DEFAULT_MACHINE_ID_FILE = '/etc/machine-id'


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def run_cmd(args, *, timeout=45, check=True):
    res = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=timeout)
    if check and res.returncode != 0:
        raise RuntimeError(f'COMMAND_FAILED:{args[0]}:{res.stderr.strip() or res.returncode}')
    return res


def load_gate_module():
    gate_src = Path(__file__).resolve().parent / 'worker-maintenance-gate.py'
    info = gate_src.lstat()
    require(stat.S_ISREG(info.st_mode), 'GATE_SOURCE_NOT_REGULAR')
    if os.geteuid() == 0:
        pinfo = gate_src.parent.lstat()
        require(stat.S_ISDIR(pinfo.st_mode) and pinfo.st_uid == 0 and not pinfo.st_mode & 0o022,
                'GATE_SOURCE_DIR_NOT_ROOT_OWNED')
        require(info.st_uid == 0 and not info.st_mode & 0o022, 'GATE_SOURCE_NOT_ROOT_OWNED')
    spec = importlib.util.spec_from_file_location('worker_maintenance_gate', gate_src)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, gate_src


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def atomic_write(path, data, mode=0o644, uid=0, gid=0):
    path = Path(path)
    fd, tmp_name = tempfile.mkstemp(prefix='.' + path.name + '.', dir=str(path.parent))
    try:
        os.fchmod(fd, mode)
        if os.geteuid() == 0:
            os.fchown(fd, uid, gid)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_name, str(path))
        dir_fd = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        if os.path.lexists(tmp_name):
            os.unlink(tmp_name)


def unit_props(unit):
    res = run_cmd([
        '/usr/bin/systemctl', '--no-ask-password', 'show', unit, '--all',
        '-p', 'User,Group,MainPID,InvocationID,ActiveState,SubState,KillMode,SendSIGKILL,NoNewPrivileges,ExecStop,ExecStopPost,WorkingDirectory,ExecStart,DropInPaths',
    ])
    props = {}
    for line in res.stdout.splitlines():
        if '=' in line:
            key, val = line.split('=', 1)
            props[key] = val
    return props


def parse_extra_lock(spec):
    parts = spec.split(':')
    require(len(parts) in (2, 3), 'INVALID_EXTRA_LOCK')
    lock_path, uid_text = parts[0], parts[1]
    create = False
    if len(parts) == 3:
        require(parts[2] == 'create', 'INVALID_EXTRA_LOCK')
        create = True
    require(lock_path.startswith('/') and '..' not in Path(lock_path).parts, 'INVALID_EXTRA_LOCK')
    require(re.fullmatch(r'[0-9]+', uid_text), 'INVALID_EXTRA_LOCK')
    item = {'path': lock_path, 'expectedUid': int(uid_text)}
    if create:
        item['create'] = True
    return item


def detect_release_root(worker_cwd, home, worker_entry):
    if worker_cwd:
        cwd_path = Path(worker_cwd)
        entry_parts = Path(worker_entry).parts
        # Typical WorkingDirectory is <releaseRoot>/<release>/packages/happy-cli
        if len(entry_parts) >= 2 and cwd_path.name == entry_parts[1] and cwd_path.parent.name == entry_parts[0]:
            return str(cwd_path.parents[2])
    return str(Path(home) / '.local/share/happy-automation/releases')


def detect_global_cli_mode(global_cli, release_root):
    p = Path(global_cli)
    if p.is_symlink():
        resolved = p.resolve()
        rr = Path(release_root).resolve()
        if rr in resolved.parents:
            return 'symlink'
        raise RuntimeError('GLOBAL_CLI_SYMLINK_OUTSIDE_RELEASE_ROOT')
    if p.is_file():
        return 'preserve'
    return 'symlink'


def detect_config(args, gate):
    unit = args.unit
    props = unit_props(unit)
    require(props.get('ActiveState') == 'active', 'WORKER_NOT_ACTIVE')
    main_pid = int(props.get('MainPID') or '0')
    require(main_pid > 0, 'WORKER_PID_MISSING')

    user = args.user or props.get('User', '')
    require(bool(user), 'WORKER_USER_MISSING')
    pw = pwd.getpwnam(user)
    uid, gid, home = pw.pw_uid, pw.pw_gid, pw.pw_dir
    require(uid > 0, 'NON_ROOT_WORKER_USER_REQUIRED')
    require(props.get('User') == user, 'WORKER_USER_MISMATCH')

    group = props.get('Group', '')
    kill_mode = props.get('KillMode', '')
    no_new_privs = props.get('NoNewPrivileges', '')
    send_sigkill = props.get('SendSIGKILL', '')
    require(kill_mode == 'process', 'WORKER_KILLMODE_MUST_BE_PROCESS')
    require(no_new_privs == 'yes', 'WORKER_NO_NEW_PRIVS_REQUIRED')
    require(send_sigkill in ('yes', 'no'), 'WORKER_SEND_SIGKILL_UNKNOWN')
    require(not props.get('ExecStop') and not props.get('ExecStopPost'), 'WORKER_EXEC_STOP_UNSUPPORTED')

    node_exe = args.node
    if not node_exe:
        exe_link = Path(f'/proc/{main_pid}/exe')
        node_exe = os.readlink(exe_link)
    require(Path(node_exe).is_file() and os.access(node_exe, os.X_OK), 'NODE_EXECUTABLE_INVALID')

    worker_config = args.worker_config
    cfg_path = Path(worker_config)
    require(cfg_path.is_file() and not cfg_path.is_symlink(), 'WORKER_CONFIG_INVALID')
    worker_cfg = json.loads(cfg_path.read_text())
    profile = worker_cfg.get('happyHomeDirectory')
    require(isinstance(profile, str) and profile.startswith('/'), 'WORKER_PROFILE_INVALID')
    machine_id_file = args.machine_id_file
    mid_path = Path(machine_id_file)
    require(mid_path.is_file() and not mid_path.is_symlink(), 'MACHINE_ID_FILE_INVALID')
    mid_info = mid_path.lstat()
    require(stat.S_ISREG(mid_info.st_mode) and not mid_info.st_mode & 0o022, 'MACHINE_ID_FILE_UNSAFE')
    require(bool(mid_path.read_text().strip()), 'MACHINE_ID_EMPTY')

    release_root = args.release_root or detect_release_root(props.get('WorkingDirectory', ''), home, args.worker_entry)
    dropin_dir = str(Path('/etc/systemd/system') / (unit + '.d'))
    global_cli = args.global_cli or str(Path(home) / '.local/bin/happy')
    global_cli_mode = args.global_cli_mode or detect_global_cli_mode(global_cli, release_root)
    require(global_cli_mode in ('symlink', 'preserve'), 'INVALID_GLOBAL_CLI_MODE')

    locks = [{'path': args.lock, 'expectedUid': 0}]
    for extra in args.extra_lock or []:
        locks.append(parse_extra_lock(extra))

    cfg = {
        'schemaVersion': 1,
        'unit': unit,
        'user': user,
        'group': group,
        'uid': uid,
        'gid': gid,
        'home': home,
        'killMode': kill_mode,
        'sendSIGKILL': send_sigkill,
        'noNewPrivileges': no_new_privs,
        'dropinDir': dropin_dir,
        'workerConfig': worker_config,
        'workerEntry': args.worker_entry,
        'nodeExecutable': node_exe,
        'releaseRoot': release_root,
        'profile': profile,
        'queueBaseDir': args.queue_base_dir or str(Path(home) / '.local/state/happy-control/machines'),
        'machineIdFile': machine_id_file,
        'globalCli': global_cli,
        'globalCliMode': global_cli_mode,
        'socket': args.socket,
        'userRoot': args.user_root or str(Path(home) / '.local/state/happy-worker-maintenance'),
        'locks': locks,
    }
    gate.validate_config(cfg)
    return cfg, {'MainPID': str(main_pid), 'InvocationID': props.get('InvocationID', '')}


def render_socket_unit(cfg):
    return (
        '[Unit]\n'
        'Description=Private maintenance socket for Happy Worker\n\n'
        '[Socket]\n'
        f'ListenStream={cfg["socket"]}\n'
        f'SocketUser={cfg["user"]}\n'
        'SocketMode=0600\n'
        'Accept=yes\n'
        'RemoveOnStop=yes\n\n'
        '[Install]\n'
        'WantedBy=sockets.target\n'
    ).encode()


def render_service_unit(cfg):
    return (
        '[Unit]\n'
        'Description=Locked Happy Worker maintenance connection\n\n'
        '[Service]\n'
        f'ExecStart=/usr/bin/python3 -I -B {GATE_DEST}\n'
        'StandardInput=socket\n'
        'StandardOutput=socket\n'
        'StandardError=journal\n'
        'UMask=0077\n'
        'NoNewPrivileges=yes\n'
        'ProtectSystem=strict\n'
        'ProtectHome=yes\n'
        f'ReadWritePaths={cfg["dropinDir"]}\n'
        'PrivateTmp=yes\n'
        'PrivateDevices=yes\n'
        'ProtectKernelTunables=yes\n'
        'ProtectControlGroups=yes\n'
        'RestrictAddressFamilies=AF_UNIX\n'
        'CapabilityBoundingSet=\n'
    ).encode()


def socket_connections():
    res = run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'show', SOCKET_NAME,
                   '-p', 'ActiveState,NConnections,NCurrentConnections'], check=False)
    if res.returncode != 0:
        return 'inactive', 0
    props = dict(line.split('=', 1) for line in res.stdout.splitlines() if '=' in line)
    active = props.get('ActiveState', 'inactive')
    count = int(props.get('NCurrentConnections') or props.get('NConnections') or '0')
    return active, count


def check_linger(user):
    res = run_cmd(['/usr/bin/loginctl', 'show-user', user, '-p', 'Linger', '--value'], check=False)
    return res.stdout.strip() if res.returncode == 0 else 'unknown'


def ensure_root_lock(lock_path):
    p = Path(lock_path)
    parent = p.parent
    if not parent.exists():
        parent.mkdir(mode=0o755, parents=True)
        os.chown(parent, 0, 0)
    else:
        pinfo = parent.lstat()
        require(stat.S_ISDIR(pinfo.st_mode) and pinfo.st_uid == 0 and not pinfo.st_mode & 0o022, 'UNSAFE_LOCK_DIR')
    if not os.path.lexists(p):
        fd = os.open(p, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            os.fchown(fd, 0, 0)
            os.fsync(fd)
        finally:
            os.close(fd)
    info = p.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and not info.st_mode & 0o077, 'UNSAFE_LOCK_FILE')


def ensure_user_root(cfg):
    root = Path(cfg['userRoot'])
    parent = root.parent
    if not parent.exists():
        parent.mkdir(mode=0o755, parents=True)
        os.chown(parent, cfg['uid'], cfg['gid'])
    if not root.exists():
        root.mkdir(mode=0o700)
        os.chown(root, cfg['uid'], cfg['gid'])
    info = root.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == cfg['uid'] and not info.st_mode & 0o077, 'UNSAFE_USER_ROOT')


def do_install(args):
    require(os.geteuid() == 0, 'ROOT_REQUIRED')
    gate, gate_src = load_gate_module()
    cfg, worker_before = detect_config(args, gate)

    active, conn_count = socket_connections()
    require(conn_count == 0, 'MAINTENANCE_SOCKET_BUSY')

    ensure_root_lock(cfg['locks'][0]['path'])
    if not INSTALL_DIR.exists():
        INSTALL_DIR.mkdir(mode=0o755, parents=True)
        os.chown(INSTALL_DIR, 0, 0)
    else:
        dinfo = INSTALL_DIR.lstat()
        require(stat.S_ISDIR(dinfo.st_mode) and dinfo.st_uid == 0 and not dinfo.st_mode & 0o022, 'UNSAFE_INSTALL_DIR')

    dropin_dir = Path(cfg['dropinDir'])
    require(dropin_dir.is_dir() and dropin_dir.resolve(strict=True) == dropin_dir
            and dropin_dir.lstat().st_uid == 0 and not dropin_dir.lstat().st_mode & 0o022, 'UNSAFE_DROPIN_DIR')

    gate_bytes = gate_src.read_bytes()
    config_bytes = (json.dumps(cfg, indent=2) + '\n').encode()
    socket_bytes = render_socket_unit(cfg)
    service_bytes = render_service_unit(cfg)

    targets = [
        (GATE_DEST, gate_bytes),
        (CONFIG_DEST, config_bytes),
        (SOCKET_DEST, socket_bytes),
        (SERVICE_DEST, service_bytes),
    ]

    BACKUP_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chown(BACKUP_ROOT, 0, 0)
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup_dir = BACKUP_ROOT / stamp
    suffix = 0
    while backup_dir.exists():
        suffix += 1
        backup_dir = BACKUP_ROOT / f'{stamp}-{suffix}'
    backup_dir.mkdir(mode=0o700)
    os.chown(backup_dir, 0, 0)

    record = {
        'version': 1,
        'createdAt': stamp,
        'unit': cfg['unit'],
        'socketPreviouslyActive': active == 'active',
        'files': {},
        'installedSHA256': {},
    }
    for dest, new_bytes in targets:
        if os.path.lexists(dest):
            binfo = dest.lstat()
            require(stat.S_ISREG(binfo.st_mode) and binfo.st_uid == 0 and binfo.st_nlink == 1, f'UNSAFE_EXISTING_FILE:{dest}')
            old_bytes = dest.read_bytes()
            saved = backup_dir / dest.name
            atomic_write(saved, old_bytes, mode=0o600, uid=0, gid=0)
            record['files'][str(dest)] = {'existed': True, 'backup': str(saved), 'sha256': sha256_bytes(old_bytes)}
        else:
            record['files'][str(dest)] = {'existed': False}
        record['installedSHA256'][str(dest)] = sha256_bytes(new_bytes)
    atomic_write(backup_dir / 'manifest.json', (json.dumps(record, indent=2) + '\n').encode(), mode=0o600, uid=0, gid=0)

    socket_changed = (not os.path.lexists(SOCKET_DEST)) or (SOCKET_DEST.read_bytes() != socket_bytes)
    for dest, new_bytes in targets:
        atomic_write(dest, new_bytes, mode=0o644, uid=0, gid=0)

    ensure_user_root(cfg)
    run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'daemon-reload'])
    run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'enable', '--now', SOCKET_NAME])
    if socket_changed and active == 'active':
        run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'restart', SOCKET_NAME])

    verify = run_cmd(['/usr/bin/systemd-analyze', 'verify', str(SOCKET_DEST), str(SERVICE_DEST)], check=False)
    sock_path = Path(cfg['socket'])
    require(sock_path.exists() and stat.S_ISSOCK(sock_path.lstat().st_mode), 'SOCKET_NOT_LISTENING')
    sinfo = sock_path.lstat()
    require(sinfo.st_uid == cfg['uid'] and stat.S_IMODE(sinfo.st_mode) == 0o600, 'SOCKET_OWNERSHIP_INVALID')

    worker_after_props = unit_props(cfg['unit'])
    worker_after = {'MainPID': worker_after_props.get('MainPID', ''), 'InvocationID': worker_after_props.get('InvocationID', '')}
    require(worker_after == worker_before, 'WORKER_CHANGED_DURING_INSTALL')

    print(json.dumps({
        'status': 'installed',
        'backupDir': str(backup_dir),
        'socket': cfg['socket'],
        'socketActive': run_cmd(['/usr/bin/systemctl', 'is-active', SOCKET_NAME]).stdout.strip(),
        'socketUid': sinfo.st_uid,
        'socketMode': oct(stat.S_IMODE(sinfo.st_mode)),
        'linger': check_linger(cfg['user']),
        'workerUnchanged': worker_after == worker_before,
        'workerPID': int(worker_after['MainPID']),
        'installedSHA256': record['installedSHA256'],
        'systemdAnalyzeOk': verify.returncode == 0,
        'config': cfg,
    }, indent=2))


def do_rollback(args):
    require(os.geteuid() == 0, 'ROOT_REQUIRED')
    active, conn_count = socket_connections()
    require(conn_count == 0, 'MAINTENANCE_SOCKET_BUSY')

    if args.backup:
        backup_dir = Path(args.backup)
    else:
        candidates = sorted(p for p in BACKUP_ROOT.iterdir() if p.is_dir() and (p / 'manifest.json').is_file()) if BACKUP_ROOT.is_dir() else []
        require(candidates, 'NO_BACKUP_AVAILABLE')
        backup_dir = candidates[-1]

    manifest_path = backup_dir / 'manifest.json'
    require(manifest_path.is_file() and not manifest_path.is_symlink(), 'BACKUP_MANIFEST_MISSING')
    record = json.loads(manifest_path.read_text())
    unit = record.get('unit', args.unit)
    worker_before = unit_props(unit)

    if active == 'active':
        run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'disable', '--now', SOCKET_NAME])
    for dest_str, meta in record['files'].items():
        dest = Path(dest_str)
        if meta.get('existed'):
            saved = Path(meta['backup'])
            require(saved.is_file() and sha256_bytes(saved.read_bytes()) == meta['sha256'], f'BACKUP_CORRUPT:{saved}')
            atomic_write(dest, saved.read_bytes(), mode=0o644, uid=0, gid=0)
        elif os.path.lexists(dest):
            dest.unlink()
    run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'daemon-reload'])
    if record.get('socketPreviouslyActive'):
        run_cmd(['/usr/bin/systemctl', '--no-ask-password', 'enable', '--now', SOCKET_NAME])

    worker_after = unit_props(unit)
    require(worker_after.get('MainPID') == worker_before.get('MainPID')
            and worker_after.get('InvocationID') == worker_before.get('InvocationID'),
            'WORKER_CHANGED_DURING_ROLLBACK')
    print(json.dumps({
        'status': 'rolled_back',
        'backupDir': str(backup_dir),
        'socketPreviouslyActive': bool(record.get('socketPreviouslyActive')),
        'workerUnchanged': True,
        'workerPID': int(worker_after.get('MainPID') or '0'),
    }, indent=2))


def do_status(args):
    active, conn_count = socket_connections()
    config_exists = CONFIG_DEST.is_file()
    cfg = json.loads(CONFIG_DEST.read_text()) if config_exists else None
    user = cfg['user'] if cfg else (args.user or 'dev')
    uid = cfg['uid'] if cfg else pwd.getpwnam(user).pw_uid
    sock_path = Path(cfg['socket'] if cfg else args.socket)
    sock_info = sock_path.lstat() if sock_path.exists() else None
    bus = Path(f'/run/user/{uid}/bus')
    print(json.dumps({
        'installed': GATE_DEST.is_file() and config_exists,
        'gateExists': GATE_DEST.is_file(),
        'configExists': config_exists,
        'socketActive': active,
        'socketConnections': conn_count,
        'socketExists': sock_info is not None,
        'socketUid': sock_info.st_uid if sock_info else None,
        'socketMode': oct(stat.S_IMODE(sock_info.st_mode)) if sock_info else None,
        'linger': check_linger(user),
        'userBus': bus.is_socket(),
        'config': cfg,
    }, indent=2))


def main(argv=None):
    parser = argparse.ArgumentParser(description='Install/update/rollback generic Happy Worker maintenance channel')
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--detect', action='store_true', help='Read-only host/service detection preview')
    mode.add_argument('--install', action='store_true', help='Install or update maintenance channel (root)')
    mode.add_argument('--rollback', action='store_true', help='Roll back channel from backup (root)')
    mode.add_argument('--status', action='store_true', help='Show channel status')

    parser.add_argument('--unit', default=DEFAULT_UNIT)
    parser.add_argument('--user', default=None)
    parser.add_argument('--node', default=None)
    parser.add_argument('--worker-config', default=DEFAULT_WORKER_CONFIG)
    parser.add_argument('--worker-entry', default=DEFAULT_WORKER_ENTRY)
    parser.add_argument('--release-root', default=None)
    parser.add_argument('--queue-base-dir', default=None)
    parser.add_argument('--machine-id-file', default=DEFAULT_MACHINE_ID_FILE)
    parser.add_argument('--global-cli', default=None)
    parser.add_argument('--global-cli-mode', choices=('symlink', 'preserve'), default=None)
    parser.add_argument('--lock', default=DEFAULT_LOCK)
    parser.add_argument('--extra-lock', action='append', default=[])
    parser.add_argument('--socket', default=DEFAULT_SOCKET)
    parser.add_argument('--user-root', default=None)
    parser.add_argument('--backup', default=None)
    args = parser.parse_args(argv)

    if args.detect:
        gate, _ = load_gate_module()
        cfg, worker = detect_config(args, gate)
        print(json.dumps({
            'worker': worker,
            'linger': check_linger(cfg['user']),
            'config': cfg,
        }, indent=2))
        return 0
    if args.install:
        do_install(args)
        return 0
    if args.rollback:
        do_rollback(args)
        return 0
    do_status(args)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
