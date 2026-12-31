import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

m = runpy.run_path(str(Path(__file__).with_name('stack-snapshots.py')))


class Rotation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name) / 'maintenance'
        self.audit = self.base / '.stack-rotation'
        self.audit.mkdir(parents=True)
        self.src = {}
        for key in m['REQUIRED']:
            f = Path(temp.name) / key
            f.write_text(key)
            self.src[key] = str(f)

    def create(self, key, kind='database-migration', ok=True):
        folder = self.audit / key
        folder.mkdir()
        Path(self.src['testloop']).write_text(key)
        m['record'](folder / 'request.json', dict(kind=kind, writersStopped=True, sources=self.src))
        m['capture'](self.base, kind, key, lambda: None)
        if ok:
            proof = dict.fromkeys(['dependencies', 'control', 'references', 'restore', 'acceptance'], 'passed')
            proof.update(manifest=m['read'](folder / 'capture.json')['manifest'],
                         captureSHA256=m['digest'](folder / 'capture.json'), queue=1,
                         sqliteIntegrity=1, relayTables=1, hindsightDumpTables=1)
            m['record'](folder / 'restore.json', proof)
        return self.base / ('stack-' + key) / 'snapshot'

    def rotate(self, apply=True, guard=lambda _: None):
        return m['rotate'](self.base, apply, guard)

    def test_code_skips(self):
        self.assertEqual(m['capture'](self.base, 'code', '', self.fail), 'SKIP_CODE')
        self.assertEqual(list(self.audit.iterdir()), [])

    def test_continuous(self):
        one = self.create('one')
        two = self.create('two', 'major-upgrade')
        self.assertEqual(self.rotate()['released'], 0)
        for key in ['three', 'four', 'five']:
            new = self.create(key)
            self.assertEqual(self.rotate(False)['released'], 0)
            self.assertTrue(one.exists())
            self.assertGreater(self.rotate()['released'], 0)
            self.assertFalse(one.exists())
            self.assertTrue(two.exists() and new.exists())
            self.assertEqual(self.rotate()['released'], 0)
            one, two = two, new
        self.assertEqual(Path(self.src['testloop']).read_text(), 'five')

    def test_no_proof(self):
        points = [self.create('a'), self.create('b'), self.create('c', ok=False)]
        self.assertEqual(self.rotate()['released'], 0)
        self.assertTrue(all(p.exists() for p in points))

    def test_mismatch(self):
        first = self.create('a')
        self.create('b')
        last = self.create('c')
        (last / 'testloop').unlink()
        (last / 'testloop').symlink_to(self.src['testloop'])
        with self.assertRaises(ValueError):
            self.rotate()
        self.assertTrue(first.exists())

    def test_shared(self):
        first = self.create('a')
        self.create('b')
        self.create('c')
        os.link(first / 'testloop', self.base / 'elsewhere')
        with self.assertRaisesRegex(ValueError, 'EXTERNAL_LINK'):
            self.rotate()

    def test_busy(self):
        first = self.create('a')
        self.create('b')
        self.create('c')
        def busy(_):
            raise BlockingIOError()
        with self.assertRaises(BlockingIOError):
            self.rotate(guard=busy)
        self.assertTrue(first.exists())

    def test_failed_restore(self):
        first = self.create('a')
        self.create('b')
        self.create('c')
        f = self.audit / 'c/restore.json'
        f.write_text(json.dumps(dict(m['read'](f), restore='failed')))
        with self.assertRaisesRegex(ValueError, 'UNVERIFIED'):
            self.rotate()
        self.assertTrue(first.exists())

    def test_apply_skips_missing_nonroot_lock_and_worker_not_stable(self):
        root_lock = self.base / '.worker-release.lock'
        root_lock.write_text('')
        missing_user_lock = self.base / 'testloop-release-switch.lock'
        env = {
            'uid': 1000,
            'locks': [
                {'path': str(root_lock), 'expectedUid': 0},
                {'path': str(missing_user_lock), 'expectedUid': 1000, 'create': True},
            ],
        }
        worker_mod = runpy.run_path(str(Path(__file__).with_name('worker-release.py')))
        worker_mod['default_runtime_env'] = lambda: env
        real_open = os.open
        real_fstat = os.fstat
        real_lstat = Path.lstat
        seen_open = []

        def spy_open(path, flags, mode=0o777):
            seen_open.append((str(path), flags))
            return real_open(path, flags, mode)

        def fake_fstat(fd):
            st = list(real_fstat(fd))
            path = os.readlink(f'/proc/self/fd/{fd}')
            st[4] = 0 if path == str(root_lock) else 1000
            return os.stat_result(st)

        def fake_lstat(p):
            st = real_lstat(p)
            return type('Stat', (), {k: (0 if k == 'st_uid' else getattr(st, k))
                                     for k in ('st_mode', 'st_ino', 'st_dev', 'st_nlink', 'st_uid',
                                               'st_gid', 'st_size', 'st_ctime_ns', 'st_blocks')})()

        buf = io.StringIO()
        g = m['main'].__globals__
        with patch.dict(g, {'BASE': self.base, 'TOOLS': Path(__file__).resolve().parent, 'here': Path(__file__).resolve().parent}), \
             patch.object(os, 'geteuid', return_value=0), \
             patch.object(os, 'open', side_effect=spy_open), \
             patch.object(os, 'fstat', side_effect=fake_fstat), \
             patch.object(Path, 'lstat', fake_lstat), \
             patch.object(runpy, 'run_path', return_value=worker_mod), \
             contextlib.redirect_stdout(buf):
            rc = m['main'](['--apply'])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(buf.getvalue()), {'retained': 'USER_RUNTIME_LOCK_MISSING', 'deletedBytes': 0})
            self.assertFalse(missing_user_lock.exists())
            user_calls = [flags for path, flags in seen_open if path == str(missing_user_lock)]
            self.assertEqual(len(user_calls), 1)
            self.assertEqual(user_calls[0] & os.O_CREAT, 0)

            # --plan and --before still fail closed on missing non-root lock.
            with self.assertRaises(FileNotFoundError):
                m['main'](['--plan'])
            with self.assertRaises(FileNotFoundError):
                m['main'](['--before', 'database-migration', '--id', 'mig-1'])

            # WORKER_NOT_STABLE under --apply exits 0 with JSON.
            missing_user_lock.write_text('')
            buf2 = io.StringIO()
            with patch.dict(g, {'rotate': lambda *a, **k: (_ for _ in ()).throw(RuntimeError('WORKER_NOT_STABLE'))}), \
                 contextlib.redirect_stdout(buf2):
                rc2 = m['main'](['--apply'])
            self.assertEqual(rc2, 0)
            self.assertEqual(json.loads(buf2.getvalue()), {'retained': 'WORKER_NOT_STABLE', 'deletedBytes': 0})

            # Missing root lock fails closed even under --apply.
            root_lock.unlink()
            with self.assertRaises(FileNotFoundError):
                m['main'](['--apply'])


if __name__ == '__main__':
    unittest.main()
