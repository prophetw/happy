import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

m = runpy.run_path(str(Path(__file__).with_name('history-rotation.py')))
plan, rotate, digest = (m[k] for k in ('plan', 'rotate', 'digest'))


class Rotation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.audit = self.root / '.history-rotation'
        self.audit.mkdir()
        image = self.root / m['IMAGE']
        image.parent.mkdir()
        image.write_bytes(b'image')
        self.names = []
        self.add_point(1)
        self.add_point(2)
        self.stage = self.p / 'web-git-rollback.tar'

    def add_point(self, i):
        name = 'dot-input-test-' + str(i)
        self.names.append(name)
        self.p = p = self.root / name / 'forward/cold-forward'
        p.mkdir(parents=True)
        (p.parent / 'status.json').write_text('{"success":true,"phase":"online"}')
        d = dict.fromkeys(['testloop', 'native-homes', 'volume-happy-dots-hindsight',
                           'old-worker', 'old-host', 'old-producer'], {})
        pg = p / 'volume-happy-relay-relay-1/pglite/global/pg_control'
        pg.parent.mkdir(parents=True)
        pg.write_text(str(i))
        d['volume-happy-relay-relay-1'] = {'hash': digest(pg)}
        for label in m['LABELS']:
            f = p / ('web-git-' + label + '.tar')
            f.write_text(str(i))
            key = 'web-commit-' + label
            (p / key).write_bytes(f.read_bytes())
            d[key] = dict(source=str(f), files={'.': ['file', 1, digest(f)]})
        (p / 'manifest.json').write_text(json.dumps(d))
        (p / 'verification.json').write_text(json.dumps(dict(
            manifestSHA256=digest(p / 'manifest.json'), sqliteIntegrity=['db'],
            forwardRollbackOnRealCopy={'before': 1})))

    def accept(self):
        p = self.audit / 'plan.json'
        approved = plan(self.root, self.names)
        p.write_text(json.dumps(approved))
        copies = [dict(manifest=x['hashes'][1], roots=8, sqliteIntegrity=1,
                       relayTables=1, hindsightDumpTables=1) for x in approved['points']]
        evidence = self.audit / 'restore.json'
        evidence.write_text(json.dumps(dict(copies=copies)))
        proof = dict.fromkeys(['acceptance', 'restore', 'references', 'dependencies',
                               'database', 'images'], 'passed')
        proof['planSHA256'] = digest(p)
        proof['evidenceSHA256'] = digest(evidence)
        (self.audit / 'history-acceptance.json').write_text(json.dumps(proof))

    def run_once(self, guard=lambda names: None):
        return rotate(self.root, self.audit, guard)

    def test_repeated_acceptance(self):
        for i in range(3, 6):
            self.accept()
            self.assertGreater(self.run_once(), 0)
            self.assertEqual(self.run_once(), 0)
            self.assertTrue((self.p / 'web-commit-candidate').exists())
            self.add_point(i)

    def test_requires_two(self):
        with self.assertRaises(ValueError):
            plan(self.root, self.names[:1])
        with self.assertRaises(ValueError):
            plan(self.root, self.names[:1] * 2)
        self.assertEqual(self.run_once(), 0)

    def test_symlink(self):
        self.accept()
        self.stage.unlink()
        self.stage.symlink_to(self.p / 'web-commit-rollback')
        with self.assertRaises(ValueError):
            self.run_once()

    def test_changed_evidence(self):
        self.accept()
        (self.audit / 'restore.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'EVIDENCE_CHANGED'):
            self.run_once()

    def test_missing_rehearsal(self):
        self.accept()
        e = self.audit / 'restore.json'
        d = json.loads(e.read_bytes())
        d['copies'][0]['relayTables'] = 0
        e.write_text(json.dumps(d))
        f = self.audit / 'history-acceptance.json'
        f.write_text(json.dumps(dict(json.loads(f.read_bytes()), evidenceSHA256=digest(e))))
        with self.assertRaisesRegex(ValueError, 'RESTORE_NOT_COVERED'):
            self.run_once()

    def test_shared(self):
        self.accept()
        os.link(self.stage, self.root / 'shared')
        with self.assertRaises(ValueError):
            self.run_once()

    def test_replaced(self):
        self.accept()
        f = self.root / 'other'
        f.write_bytes(self.stage.read_bytes())
        f.replace(self.stage)
        with self.assertRaises(ValueError):
            self.run_once()

    def test_restore_changed(self):
        self.accept()
        (self.p / 'volume-happy-relay-relay-1/pglite/global/pg_control').write_text('x')
        with self.assertRaises(ValueError):
            self.run_once()

    def test_conflict(self):
        self.accept()
        def busy(names):
            raise BlockingIOError()
        with self.assertRaises(BlockingIOError):
            self.run_once(busy)
        self.assertTrue(self.stage.exists())
        self.assertGreater(self.run_once(), 0)

    def test_interrupted(self):
        self.accept()
        calls = []
        def changed(names):
            calls.append(1)
            if len(calls) == 2:
                raise RuntimeError()
        with self.assertRaises(RuntimeError):
            self.run_once(changed)
        with self.assertRaisesRegex(ValueError, 'INTERRUPTED'):
            self.run_once()

    def test_apply_skips_missing_nonroot_lock_and_worker_not_stable(self):
        root_lock = self.root / '.worker-release.lock'
        root_lock.write_text('')
        missing_user_lock = self.root / 'testloop-release-switch.lock'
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
        with patch.dict(g, {'BASE': self.root, 'TOOLS': Path(g['__file__']).parent}), \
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

            # --preview still fails closed on missing non-root lock.
            with self.assertRaises(FileNotFoundError):
                m['main'](['--preview', *self.names])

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
