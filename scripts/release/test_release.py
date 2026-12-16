"""Run with python3 -B scripts/release/test_release.py [candidate ...]. Never publishes."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import artifacts as a
import main
import publish


class FailClosed(unittest.TestCase):
    def test_hermes(self):
        with self.assertRaisesRegex(ValueError, 'Hermes header'):
            a.hermes(b'_estimatedEnds fake', 'android', 'a' * 40)

    def test_actual_entry(self):
        script = b'<script src="/_expo/static/js/web/main.js"></script>'
        with self.assertRaisesRegex(ValueError, 'revision'):
            a.entry(script, lambda _: b'buildCommitSha:"' + b'b' * 40 + b'"', 'a' * 40, '/')
        with self.assertRaisesRegex(ValueError, 'Unexpected script'):
            a.entry(script.replace(b'main', b'../../old'), lambda _: b'', 'a' * 40, '/')

    def test_handoff(self):
        with TemporaryDirectory() as tmp, patch('main.inspect'):
            root = Path(tmp)
            out = root / 'out'
            file = out / 'artifact/file'
            file.parent.mkdir(parents=True)
            file.write_bytes(b'original')
            commit = 'c' * 40
            (out / 'source-sha').write_text(commit)
            main.write(out / 'manifest.json', main.inventory(file.parent))
            main.write(out / 'release.json', dict(target='windows', sourceSHA=commit,
                       lock=a.sha(a.ROOT / 'pnpm-lock.yaml'), manifestSHA256=a.sha(out / 'manifest.json')))
            seal = a.sha(out / 'release.json')
            def check():
                main.verify('windows', out, seal, commit)
            def run(action, request):
                publish.switch_files(root / 'publish', action, 'windows', out, seal, commit, request)
            check()
            run('publish', 'first')
            run('publish', 'second')
            with self.assertRaisesRegex(ValueError, 'Later handoff'):
                run('rollback', 'first')
            old = root / 'publish/first/artifact/file'
            old.write_bytes(b'corrupt')
            with self.assertRaisesRegex(ValueError, 'Recovery bytes'):
                run('rollback', 'second')
            old.write_bytes(b'original')
            run('rollback', 'second')
            file.write_bytes(b'wrong')
            with self.assertRaisesRegex(ValueError, 'tree changed'):
                check()
            (out / 'manifest.json').write_text('[]')
            with self.assertRaisesRegex(ValueError, 'pins'):
                check()
            (out / 'release.json').write_text('{}')
            with self.assertRaisesRegex(ValueError, 'seal'):
                check()

    def test_windows_downloads(self):
        pins = a.windows_downloads()
        self.assertEqual(len(pins), 2)
        with TemporaryDirectory() as tmp, patch('artifacts.windows_downloads', return_value=pins):
            root = Path(tmp)
            for name, pin in pins.items():
                (root / name).write_bytes(b'good')
                pin.update(bytes=4, sha256=a.digest(b'good'))
            a.verify_windows_downloads(root)
            file = root / next(iter(pins))
            file.write_bytes(b'fake')
            with self.assertRaisesRegex(ValueError, 'Windows download mismatch'):
                a.verify_windows_downloads(root)
            file.unlink()
            with self.assertRaisesRegex(ValueError, 'Windows download mismatch'):
                a.verify_windows_downloads(root)

    def test_symlink(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'escape').symlink_to(a.ROOT)
            for dev in (False, True):
                with self.assertRaises(ValueError):
                    main.inventory(root, dev)


def candidate(directory):
    # These tests operate on private copies and never rewrite the original.
    import shutil
    meta = a.read(directory / 'release.json')
    target = meta['target']
    commit = meta['sourceSHA']
    seal = a.sha(directory / 'release.json')
    main.verify(target, directory, seal, commit)
    with TemporaryDirectory() as tmp:
        out = Path(tmp) / 'candidate'
        shutil.copytree(directory, out, symlinks=True)
        root = out / 'artifact'
        if target == 'web':
            file = root / 'index.html'
        elif target.endswith('-ota'):
            file = root / a.read(root / 'metadata.json')['fileMetadata'][target.split('-')[0]]['bundle']
        elif target == 'windows':
            file = a.one(root.glob('*.zip'))
        elif target == 'android':
            file = a.one(root.glob('*.apk'))
        else:
            raise ValueError('Use web, windows, android or an OTA')
        file.write_bytes(b'damaged')
        with unittest.TestCase().assertRaisesRegex(ValueError, 'tree changed'):
            main.verify(target, out, seal, commit)
        with unittest.TestCase().assertRaises((ValueError, subprocess.CalledProcessError)):
            main.inspect(target, root, meta)
        print('Corrupt candidate rejected', target)


if __name__ == '__main__':
    for arg in sys.argv[1:]:
        candidate(Path(arg).resolve())
    unittest.main(argv=sys.argv[:1])
