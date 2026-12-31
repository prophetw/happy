#!/usr/bin/python3
"""Rotate only the staging tar left by cold.py after copying to web-commit-*."""
from contextlib import ExitStack
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import time

BASE = Path('/var/lib/happy-automation-maintenance')
TOOLS = Path('/usr/local/lib/happy-worker-recovery')
STAGE = re.compile(r'dot-(?:stack-two-phase|input)-[a-z0-9-]{1,80}')
IMAGE = 'dot-dispatch-checkpoint-20261120-r4/original-images.tar'
LABELS = ('candidate', 'rollback')


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def trusted(path, directory=False):
    s = path.lstat()
    check((stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
          and s.st_uid == os.geteuid() and not s.st_mode & 0o022, 'UNTRUSTED')
    return s


def digest(path):
    trusted(path)
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1048576), b''):
            h.update(block)
    return h.hexdigest()


def identity(s):
    return [s.st_dev, s.st_ino, s.st_ctime_ns, s.st_size, s.st_blocks * 512]


def cold(root, name):
    check(STAGE.fullmatch(name), 'BAD_STAGE')
    path = root
    for part in (name, 'forward', 'cold-forward'):
        path /= part
        trusted(path, True)
    return path


def fingerprint(p):
    # Bind the restore rehearsal to the actual inventory, including dependency
    # symlinks. Never traverse their targets. Only staging tars may disappear.
    h = hashlib.sha256()

    def visit(path):
        for child in sorted(path.iterdir()):
            if path == p and child.name in ('web-git-candidate.tar', 'web-git-rollback.tar'):
                continue
            s = child.lstat()
            h.update(os.fsencode(child.relative_to(p)) + b'\0' + repr(identity(s)).encode())
            if stat.S_ISDIR(s.st_mode):
                visit(child)
    visit(p)
    return h.hexdigest()


def point(root, name):
    p = cold(root, name)
    status = p.parent / 'status.json'
    manifest = p / 'manifest.json'
    verification = p / 'verification.json'
    hashes = [digest(x) for x in (status, manifest, verification)]
    state = json.loads(status.read_bytes())
    receipt = json.loads(verification.read_bytes())
    check(receipt['manifestSHA256'] == hashes[1] and receipt['sqliteIntegrity']
          and receipt['forwardRollbackOnRealCopy'], 'RESTORE_PROOF')
    online = state.get('success') is True and state['phase'] == 'online'
    check(online or (state.get('restored') is True and state['phase'] == 'original-stack-available'),
          'UNSETTLED')
    data = json.loads(manifest.read_bytes())
    check({'testloop', 'native-homes', 'volume-happy-dots-hindsight',
           'old-worker', 'old-host', 'old-producer'} <= data.keys(), 'INCOMPLETE')
    relay = p / 'volume-happy-relay-relay-1/pglite/global/pg_control'
    check(relay.resolve(strict=True) == relay and stat.S_ISREG(relay.lstat().st_mode)
          and relay.stat().st_nlink == 1 and 0 < relay.stat().st_size <= 65536, 'SHARED_DB')
    web = {}
    for label in LABELS:
        key = 'web-commit-' + label
        expected = data[key]
        stage = p / ('web-git-' + label + '.tar')
        target = p / key
        sha = digest(target)
        check(expected['source'] == str(stage) and stage.name not in data and
              expected['files'] == {'.': ['file', target.stat().st_size, sha]}, 'WRONG_ARCHIVE')
        web[label] = sha
    return dict(name=name, hashes=hashes, online=online, web=web, db=identity(relay.stat()),
                control=hashlib.sha256(relay.read_bytes()).hexdigest(),
                volume=hashlib.sha256(json.dumps(data['volume-happy-relay-relay-1'],
                                                 sort_keys=True).encode()).hexdigest(),
                inventory=fingerprint(p), directory=identity(p.stat())[:2])


def plan(root, names):
    trusted(root, True)
    check(root.resolve() == root and len(names) == len(set(names)), 'BAD_ROOTS')
    points = [point(root, n) for n in names]
    online = [x for x in points if x['online']]
    check(len({x['volume'] for x in online}) >= 2 and
          len({tuple(x['db'][:2]) for x in online}) == len(online), 'TWO_STACKS_REQUIRED')
    files = []
    for record in points:
        check(record['online'] or any(x['web'] == record['web'] for x in online), 'UNCONFIRMED_RETRY')
        p = cold(root, record['name'])
        for label, sha in record['web'].items():
            f = p / ('web-git-' + label + '.tar')
            if not os.path.lexists(f):
                continue
            check(digest(f) == sha, 'CONTENT_CHANGED')
            files.append(dict(name=record['name'], label=label, sha=sha, identity=identity(f.lstat())))
    trusted((root / IMAGE).parent, True)
    return dict(points=points, images=identity(trusted(root / IMAGE)), files=files)


def live_check(root, names):
    def output(*args):
        return subprocess.check_output(args, timeout=20, stderr=subprocess.DEVNULL)
    check(output('/usr/bin/systemctl', 'is-active', 'happy-automation-worker.service').strip()
          == b'active', 'WORKER_OFFLINE')
    docker = ('/usr/bin/docker', '--host=unix:///var/run/docker.sock')
    ids = output(*docker, 'ps', '-aq', '--no-trunc').split()
    containers = json.loads(output(*docker, 'inspect', *ids))
    states = {c['Name'][1:]: c['State'] for c in containers}
    for name in ('happy-relay-relay-1', 'happy-local-control-1', 'happy-dots-hindsight', 'happy-local-gateway-1'):
        state = states[name]
        check(state['Running'] and state.get('Health', {}).get('Status', 'healthy') == 'healthy', 'UNHEALTHY')
    for c in containers:
        for mount in c['Mounts']:
            source = Path(mount.get('Source', '/nonexistent')).resolve()
            check(not (root.is_relative_to(source) or source.is_relative_to(root)), 'BIND_MOUNT')
    for line in Path('/proc/self/mountinfo').read_text().splitlines():
        source, target = line.split()[3:5]
        check(not any(x.startswith(str(root) + '/') for x in (source, target)), 'NESTED_MOUNT')
    prefixes = tuple(str(root / n) + '/' for n in names)
    for proc in Path('/proc').glob('[0-9]*'):
        try:
            cmd = (proc / 'cmdline').read_bytes()
            maps = (proc / 'maps').read_text(errors='replace')
            check(not any(os.fsencode(x) in cmd for x in prefixes), 'ACTIVE_COMMAND')
            check(not any(x in maps for x in prefixes), 'MAPPED')
            for fd in [proc / 'cwd', proc / 'exe', *(proc / 'fd').iterdir()]:
                try:
                    check(not os.readlink(fd).startswith(prefixes), 'OPEN')
                except FileNotFoundError:
                    continue
        except (FileNotFoundError, ProcessLookupError):
            continue


def record(path, obj):
    with path.open('x') as f:
        json.dump(obj, f, sort_keys=True)
        f.flush()
        os.fsync(f.fileno())
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def rotate(root, audit, guard):
    trusted(audit, True)
    proof = audit / 'history-acceptance.json'
    if not proof.exists():
        return 0
    proof_sha = digest(proof)
    receipt = json.loads(proof.read_bytes())
    check(all(receipt[k] == 'passed' for k in ('acceptance', 'restore', 'references', 'dependencies',
                                              'database', 'images')), 'MISSING_ACCEPTANCE')
    key = digest(audit / 'plan.json')
    check(key == receipt['planSHA256'], 'PLAN_CHANGED')
    evidence = audit / 'restore.json'
    check(digest(evidence) == receipt['evidenceSHA256'], 'EVIDENCE_CHANGED')
    approved = json.loads((audit / 'plan.json').read_bytes())
    copies = json.loads(evidence.read_bytes())['copies']
    restored = {c['manifest'] for c in copies if all(type(c[k]) is int and c[k] > 0
                for k in ('sqliteIntegrity', 'relayTables', 'hindsightDumpTables', 'roots'))}
    required = {p['hashes'][1] for p in approved['points'] if p['online']}
    check(len(required) >= 2 and required <= restored, 'RESTORE_NOT_COVERED')
    done = audit / (key + '.done')
    pending = audit / (key + '.pending')
    if done.exists():
        return 0
    check(not pending.exists(), 'INTERRUPTED')
    names = [x['name'] for x in approved['points']]
    guard(names)
    check(approved == plan(root, names), 'IDENTITY_CHANGED')
    record(pending, dict(started=time.time(), plan=approved))
    released = 0
    for item in approved['files']:
        guard(names)
        p = cold(root, item['name'])
        label = item['label']
        f = p / ('web-git-' + label + '.tar')
        expected = next(x for x in approved['points'] if x['name'] == item['name'])
        check(identity(p.stat())[:2] == expected['directory'] and
              digest(p / ('web-commit-' + label)) == digest(f) == item['sha'], 'REPLACED')
        check(digest(proof) == proof_sha and digest(evidence) == receipt['evidenceSHA256']
              and digest(audit / 'plan.json') == key, 'APPROVAL_CHANGED')
        fd = os.open(p, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            check(identity(os.fstat(fd))[:2] == expected['directory'], 'DIRECTORY_CHANGED')
            s = os.stat(f.name, dir_fd=fd, follow_symlinks=False)
            check(identity(s) == item['identity'] and s.st_nlink == 1, 'LINK_CHANGED')
            os.unlink(f.name, dir_fd=fd)
            os.fsync(fd)
            released += s.st_blocks * 512
        finally:
            os.close(fd)
    record(done, dict(finished=time.time(), released=released, count=len(approved['files'])))
    return released


def main(argv=None):
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--preview', nargs='+')
    group.add_argument('--apply', action='store_true')
    args = parser.parse_args(argv)
    check(os.geteuid() == 0 and Path(__file__) == TOOLS / 'history-rotation.py', 'INSTALL_REQUIRED')
    trusted(BASE, True)
    os.umask(0o077)
    worker = runpy.run_path(str(TOOLS / 'worker-release.py'))
    env = worker['default_runtime_env']()
    with ExitStack() as stack:
        locks = [Path(x['path']) for x in env['locks']]
        try:
            worker['ReleaseController'](BASE, env=env)._acquire_locks(stack, {})
            initial = [identity(x.lstat()) for x in locks]
        except BlockingIOError:
            print(json.dumps(dict(retained='RELEASE_LOCK_BUSY', deletedBytes=0)) if args.apply else 'RELEASE_LOCK_BUSY')
            return 0
        except FileNotFoundError as exc:
            if not (args.apply and worker['is_missing_nonroot_lock'](exc, env)):
                raise
            print(json.dumps(dict(retained='USER_RUNTIME_LOCK_MISSING', deletedBytes=0)))
            return 0

        def guard(names):
            live_check(BASE, names)
            check(initial == [identity(x.lstat()) for x in locks], 'LOCK_CHANGED')

        if args.preview:
            guard(args.preview)
            print(json.dumps(plan(BASE, args.preview), sort_keys=True))
        else:
            audit = BASE / '.history-rotation'
            try:
                released = rotate(BASE, audit, guard) if audit.exists() else 0
            except (RuntimeError, ValueError) as exc:
                if str(exc) != 'WORKER_NOT_STABLE':
                    raise
                print(json.dumps(dict(retained=str(exc), deletedBytes=0)))
                return 0
            print('HISTORY_RELEASED_BYTES', released)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
