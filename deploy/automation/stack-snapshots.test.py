import json
import os
from pathlib import Path
import runpy
import tempfile
import unittest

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


if __name__ == '__main__':
    unittest.main()
