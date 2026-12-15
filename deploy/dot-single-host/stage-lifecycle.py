"""Private single-host build slots. The building shell holds the slot flock."""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import uuid

ROOT = Path.home() / '.local/state/happy-dot-builds'
FLAGS = os.O_DIRECTORY | os.O_NOFOLLOW


def require(ok):
    if not ok:
        raise RuntimeError('stage identity or activity changed')


def identity(s):
    return s.st_dev, s.st_ino, s.st_uid, s.st_mode


def idle(path):
    for row in Path('/proc/self/mountinfo').read_text().splitlines():
        for field in row.split()[3:5]:
            item = Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), field))
            require(not item.is_relative_to(path))
    result = subprocess.run(['lsof', '-nP', '-t', '+D', path], capture_output=True, timeout=45)
    require(result.returncode == 1 and not result.stdout and not result.stderr)


def clear(parent, name, expected, remove):
    fd = os.open(name, FLAGS, dir_fd=parent)
    released = 0
    try:
        require(identity(os.fstat(fd)) == identity(expected))
        entries = [(n, os.stat(n, dir_fd=fd, follow_symlinks=False)) for n in os.listdir(fd)]
        for n, s in entries:
            require(s.st_uid == os.getuid() and s.st_dev == expected.st_dev and n not in {
                '.git', '.payload-key', 'auth.json', 'credentials.json', 'id_rsa', 'access.key'})
            if stat.S_ISDIR(s.st_mode):
                released += clear(fd, n, s, remove)
            else:
                require(stat.S_ISREG(s.st_mode) or stat.S_ISLNK(s.st_mode))
                if remove:
                    cur = os.stat(n, dir_fd=fd, follow_symlinks=False)
                    require(identity(cur) == identity(s) and cur.st_mtime_ns == s.st_mtime_ns)
                    os.unlink(n, dir_fd=fd)
                    if cur.st_nlink == 1:
                        released += cur.st_blocks * 512
        if remove:
            require(identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) == identity(expected))
            os.rmdir(name, dir_fd=parent)
            released += expected.st_blocks * 512
    finally:
        os.close(fd)
    return released


def stage(slot, action, part=''):
    require(slot in ('1', '2', '3', '4') and part in ('', 'relay', 'runtime', 'codex-download'))
    lock = ROOT / (slot + '.lock')
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_nlink == 1)
        if action == 'sweep':
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
        else:
            # fd 9 is inherited from the building shell. Verify and retain that lock.
            require(os.path.samestat(os.fstat(9), s))
            fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        journal = ROOT / (slot + '.json')
        if action == 'start':
            require(not os.path.lexists(journal))
            path = ROOT / ('stage-' + uuid.uuid4().hex)
            path.mkdir(mode=0o700)
            with journal.open('x') as f:
                json.dump(dict(name=path.name, identity=identity(path.lstat())), f)
            print(path)
            return
        if not os.path.lexists(journal):
            return
        require(stat.S_ISREG(journal.lstat().st_mode) and journal.lstat().st_nlink == 1)
        record = json.loads(journal.read_bytes())
        require(re.fullmatch('stage-[a-f0-9]{32}', record['name']))
        root = ROOT / record['name']
        require(root.resolve() == root and list(identity(root.lstat())) == record['identity'])
        path = root / part
        idle(path)
        directory = os.open(path.parent, FLAGS)
        try:
            expected = path.lstat()
            require(stat.S_ISDIR(expected.st_mode) and expected.st_dev == root.stat().st_dev)
            clear(directory, path.name, expected, False)
            require(list(identity(root.lstat())) == record['identity'])
            size = clear(directory, path.name, expected, True)
        finally:
            os.close(directory)
        if not part:
            journal.unlink()
        print(json.dumps(dict(stage=root.name, reason=action, part=part, releasedBytes=size)))
    finally:
        os.close(fd)


if __name__ == '__main__':
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    require(ROOT.resolve() == ROOT and ROOT.stat().st_uid == os.getuid() and not ROOT.stat().st_mode & 0o077)
    if sys.argv[1:] == ['sweep']:
        for i in range(1, 5):
            try:
                stage(str(i), 'sweep')
            except Exception as e:
                print(json.dumps(dict(slot=i, retained=str(e))))
    elif sys.argv[1] in ('finish', 'start'):
        stage(sys.argv[2], sys.argv[1], *sys.argv[3:])
    else:
        raise SystemExit('invalid action')
