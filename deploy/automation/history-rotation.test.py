import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest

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


if __name__ == '__main__':
    unittest.main()
