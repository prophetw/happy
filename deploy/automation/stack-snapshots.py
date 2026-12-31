#!/usr/bin/python3
"""Local cold stack capture and rotation. Only system-maintained points can retire."""
from collections import Counter
from contextlib import ExitStack
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import time

here = Path(__file__).resolve().parent
history = runpy.run_path(str(here / 'history-rotation.py'))
BASE, TOOLS = history['BASE'], history['TOOLS']
trusted, check, record, digest = (history[k] for k in ('trusted', 'check', 'record', 'digest'))
KINDS = ('database-migration', 'major-upgrade')
RELAY = 'volume-happy-relay-relay-1'
MEMORY = 'volume-happy-dots-hindsight'
REQUIRED = {RELAY, MEMORY, 'testloop', 'native-homes', 'shared-memory', 'control',
            'gateway-config', 'compose', 'worker-config', 'machine-ledgers', 'old-worker',
            'old-host', 'old-producer', 'old-host-runtime-deps', 'old-producer-root-dependencies',
            'web', 'units', 'happy-profile', 'images'}
ID = re.compile('[a-z0-9][a-z0-9-]{0,79}')
LEGACY = re.compile(r'dot-(?:dispatch-checkpoint|stack-two-phase|input)-[a-z0-9-]+/'
                    r'(?:cold-reader|bridge/cold-bridge|forward/cold-forward)')


def read(p):
    trusted(p)
    return json.loads(p.read_bytes())


def sha(p):
    h = hashlib.sha256()
    with p.open('rb') as stream:
        for b in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(b)
    return h.hexdigest()


def contents(p):
    if p.is_symlink():
        return ['link', os.readlink(p)]
    s = p.lstat()
    if stat.S_ISREG(s.st_mode):
        return ['file', s.st_size, sha(p)]
    check(stat.S_ISDIR(s.st_mode), 'SPECIAL_FILE')
    result = {}
    for child in p.iterdir():
        check(child.name != '.git', 'CHECKOUT')
        result[child.name] = contents(child)
    return result


def inventory(p):
    """Bind complete trees, not just manifest names. Reject links outside the point."""
    trusted(p, True)
    h = hashlib.sha256()
    data, counts, links = {}, Counter(), {}
    blocks = 0
    device = p.stat().st_dev

    def visit(path, name):
        nonlocal blocks
        s = path.lstat()
        check(s.st_dev == device and path.name != '.git', 'FOREIGN_TREE')
        ident = (s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns)
        data[name] = ident
        h.update(os.fsencode(name) + b'\0' + repr((ident, s.st_ctime_ns, s.st_nlink)).encode())
        if stat.S_ISDIR(s.st_mode):
            blocks += s.st_blocks
            for child in sorted(path.iterdir()):
                visit(child, name + '/' + child.name)
        else:
            check(stat.S_ISREG(s.st_mode) or stat.S_ISLNK(s.st_mode), 'SPECIAL_FILE')
            if stat.S_ISLNK(s.st_mode):
                check('happy-automation-maintenance' not in os.readlink(path), 'CROSS_POINT')
            if not counts[s.st_ino]:
                blocks += s.st_blocks
            counts[s.st_ino] += 1
            links[s.st_ino] = s.st_nlink

    visit(p, '')
    check(counts == links, 'EXTERNAL_LINK')
    return dict(seal=h.hexdigest(), allocated=blocks * 512, device=device), data


def host_state(expected):
    states = subprocess.check_output([
        '/usr/bin/setpriv', '--reuid=1000', '--regid=1000', '--clear-groups',
        '/usr/bin/env', '-i', 'XDG_RUNTIME_DIR=/run/user/1000',
        '/usr/bin/systemctl', '--user', 'show', '-p', 'ActiveState', '--value',
        'testloop-assistant.service', 'testloop-dot-recovery.service', 'happy-dev-8989.service'
    ], text=True)
    check(states.split() == [expected] * 3, 'HOST_STATE')


def stopped():
    # The release coordinator owns admission, draining and stopping. Never stop it here.
    state = subprocess.check_output(['/usr/bin/systemctl', 'show', '-p', 'ActiveState',
                                     '--value', 'happy-automation-worker.service'], text=True)
    check(state.strip() == 'inactive', 'WORKER_RUNNING')
    host_state('inactive')
    for name in ('happy-local-control-1', 'happy-local-gateway-1',
                 'happy-relay-relay-1', 'happy-dots-hindsight'):
        status = subprocess.check_output(['/usr/bin/docker', 'inspect', '-f',
                                          '{{.State.Status}}', name], text=True)
        check(status.strip() == 'exited', 'STACK_RUNNING')


def capture(base, kind, key, quiet=stopped):
    if kind == 'code':
        return 'SKIP_CODE'
    check(kind in KINDS and ID.fullmatch(key), 'BAD_REQUEST')
    folder = base / '.stack-rotation' / key
    trusted(folder.parent, True)
    trusted(folder, True)
    request = read(folder / 'request.json')
    check(request['kind'] == kind and request['writersStopped'] is True, 'NOT_DRAINED')
    sources = request['sources']
    check(REQUIRED <= sources.keys() and all(ID.fullmatch(k) for k in sources)
          and len(set(sources.values())) == len(sources), 'MISSING_ROOTS')
    quiet()
    out = base / ('stack-' + key) / 'snapshot'
    out.parent.mkdir(mode=0o700)
    out.mkdir(mode=0o700)
    manifest = {}
    for label, source in sources.items():
        src = Path(source)
        check(src.resolve(strict=True) == src and not src.is_relative_to(base)
              and not base.is_relative_to(src) and '.git' not in src.parts, 'UNSAFE_SOURCE')
        target = out / label
        subprocess.run(['/usr/bin/cp', '-a', '--reflink=never', '--', src, target], check=True)
        tree = contents(target)
        manifest[label] = dict(source=source, digest=hashlib.sha256(
            json.dumps(tree, sort_keys=True).encode()).hexdigest())
    for label, source in sources.items():
        check(hashlib.sha256(json.dumps(contents(Path(source)), sort_keys=True).encode()).hexdigest()
              == manifest[label]['digest'], 'SOURCE_CHANGED')
    quiet()
    record(out / 'manifest.json', manifest)
    meta, _ = inventory(out)
    record(folder / 'capture.json', dict(kind=kind, path=str(out.relative_to(base)),
           manifest=digest(out / 'manifest.json'), created=time.time_ns(), **meta))
    return 'CAPTURED_PENDING_RESTORE'


def target(base, folder, entry):
    path = entry['path']
    legacy = entry['kind'] == 'legacy'
    check((legacy and LEGACY.fullmatch(path)) or
          (entry['kind'] in KINDS and path == 'stack-' + folder.name + '/snapshot'), 'OUT_OF_SCOPE')
    p = base
    for part in Path(path).parts:
        p /= part
        trusted(p, True)
    check(digest(p / 'manifest.json') == entry['manifest'], 'MANIFEST_CHANGED')
    if legacy:
        check(digest(p.parent / 'status.json') == entry['status'], 'RELEASE_CHANGED')
        image = base / history['IMAGE']
        trusted(image.parent, True)
        check(history['identity'](trusted(image)) == entry['images'], 'IMAGES_CHANGED')
    return p


def verified(folder, entry):
    f = folder / 'restore.json'
    if not f.exists():
        return False
    proof = read(f)
    check(proof.get('captureSHA256') == digest(folder / 'capture.json')
          and proof.get('manifest') == entry['manifest']
          and all(proof.get(k) == 'passed' for k in
                  ('restore', 'dependencies', 'control', 'acceptance', 'references'))
          and all(type(proof.get(k)) is int and proof[k] > 0 for k in
                  ('sqliteIntegrity', 'relayTables', 'hindsightDumpTables', 'queue')), 'UNVERIFIED')
    return True


def remove(p, meta, data):
    # Parent directories are root-only. Never follow a symlink, including during unlink.
    for path, dirs, files, fd in os.fwalk(p, topdown=False, follow_symlinks=False):
        prefix = path[len(str(p)):]
        for name in files + dirs:
            s = os.stat(name, dir_fd=fd, follow_symlinks=False)
            old = data[prefix + '/' + name]
            check(s.st_dev == meta['device'] and (s.st_ino, s.st_mode) == old[:2], 'REPLACED')
            if stat.S_ISDIR(s.st_mode):
                os.rmdir(name, dir_fd=fd)
            else:
                check((s.st_size, s.st_mtime_ns) == old[2:], 'MODIFIED')
                os.unlink(name, dir_fd=fd)
    check(p.lstat().st_ino == data[''][0], 'POINT_REPLACED')
    p.rmdir()


def rotate(base, apply, guard):
    root = base / '.stack-rotation'
    if not root.exists():
        return {}
    trusted(root, True)
    points = []
    for folder in root.iterdir():
        trusted(folder, True)
        check(ID.fullmatch(folder.name), 'BAD_ID')
        if (folder / 'retired.json').exists() or not (folder / 'capture.json').exists():
            continue
        check(not (folder / 'retiring.json').exists(), 'INTERRUPTED')
        e = read(folder / 'capture.json')
        ok = verified(folder, e)
        if not ok and not (e['kind'] == 'legacy' and e.get('superseded') is True):
            continue
        points.append((e, folder, ok))
    points.sort(key=lambda item: item[0]['created'], reverse=True)
    keep = [item for item in points if item[2]][:2]
    if len(keep) < 2 or len(points) <= 2:
        return dict(retained=len(points), released=0)
    check(len({x['path'] for x, _, _ in points}) == len(points)
          and len({x['manifest'] for x, _, _ in keep}) == 2, 'NOT_INDEPENDENT')
    retired = [item for item in points if item not in keep]
    check(all(x['created'] < keep[-1][0]['created'] or x.get('superseded') is True
              for x, _, _ in retired), 'ORDER_UNCERTAIN')
    names = [x['path'] for x, _, _ in points]
    guard(names)
    for e, folder, valid in points:
        p = target(base, folder, e)
        meta, _ = inventory(p)
        check(all(e[k] == v for k, v in meta.items()), 'POINT_CHANGED')
        if valid:
            check(trusted(folder / 'restore.json').st_dev == p.stat().st_dev, 'FOREIGN_PROOF')
    summary = dict(keep=[f.name for _, f, _ in keep],
                   retire=[f.name for _, f, _ in reversed(retired)],
                   bytes=sum(x['allocated'] for x, _, _ in retired), released=0)
    if not apply:
        return summary
    for e, folder, _ in reversed(retired):
        p = target(base, folder, e)
        meta, data = inventory(p)
        check(all(e[k] == v for k, v in meta.items()) and read(folder / 'capture.json') == e,
              'TARGET_CHANGED')
        for saved, proof, _ in keep:
            target(base, proof, saved)
            check(read(proof / 'capture.json') == saved and verified(proof, saved), 'PROOF_CHANGED')
        guard(names)
        record(folder / 'retiring.json', dict(time=time.time(), plan=summary))
        remove(p, meta, data)
        record(folder / 'retired.json', dict(time=time.time(), released=e['allocated']))
        summary['released'] += e['allocated']
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--before', choices=('code', *KINDS))
    group.add_argument('--plan', action='store_true')
    group.add_argument('--apply', action='store_true')
    parser.add_argument('--id', default='')
    args = parser.parse_args(argv)
    check(os.geteuid() == 0 and here == TOOLS, 'INSTALL_REQUIRED')
    os.umask(0o077)
    trusted(BASE, True)
    if args.before == 'code':
        print(capture(BASE, args.before, args.id))
        return 0
    if (BASE / '.stack-rotation').exists():
        trusted(BASE / '.stack-rotation', True)
    worker = runpy.run_path(str(TOOLS / 'worker-release.py'))
    env = worker['default_runtime_env']()
    with ExitStack() as stack:
        locks = [Path(item['path']) for item in env['locks']]
        try:
            worker['ReleaseController'](BASE, env=env)._acquire_locks(stack, {})
            initial = [history['identity'](x.lstat()) for x in locks]
            for folder in (BASE / '.stack-rotation').glob('*'):
                trusted(folder, True)
                if (folder / 'capture.json').exists() and not (folder / 'retired.json').exists():
                    e = read(folder / 'capture.json')
                    if e['kind'] == 'legacy':
                        check(LEGACY.fullmatch(e['path']), 'UNKNOWN_LEGACY')
                        lock = BASE / Path(e['path']).parts[0] / 'maintenance.lock'
                        trusted(lock.parent, True)
                        trusted(lock)
                        fcntl.flock(stack.enter_context(lock.open('rb')), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if args.before:
                raise
            print(json.dumps(dict(retained='STACK_RELEASE_LOCK_BUSY', deletedBytes=0)) if args.apply else 'STACK_RELEASE_LOCK_BUSY')
            return 0
        except FileNotFoundError as exc:
            if not (args.apply and worker['is_missing_nonroot_lock'](exc, env)):
                raise
            print(json.dumps(dict(retained='USER_RUNTIME_LOCK_MISSING', deletedBytes=0)))
            return 0

        def guard(names):
            host_state('active')
            history['live_check'](BASE, names)
            check(initial == [history['identity'](x.lstat()) for x in locks], 'LOCK_CHANGED')

        if args.before:
            print(capture(BASE, args.before, args.id))
        else:
            try:
                summary = rotate(BASE, args.apply, guard)
            except (RuntimeError, ValueError) as exc:
                if not args.apply or str(exc) != 'WORKER_NOT_STABLE':
                    raise
                print(json.dumps(dict(retained=str(exc), deletedBytes=0)))
                return 0
            print('STACK_ROTATION', json.dumps(summary))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
