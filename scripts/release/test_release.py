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
    def test_remote_uses_managed_dependencies(self):
        import mobile
        commit = 'b'*40
        with (patch('main.snapshot', return_value=True),
              patch('mobile.output', return_value=commit),
              patch('mobile.identity'), patch('mobile.latest', return_value={'gitCommitHash':commit}),
              patch('mobile.subprocess.run') as run):
            mobile.remote('ios-ota', commit, {})
            calls = [call.args[0] for call in run.call_args_list]
            self.assertIn(['bash', 'scripts/release/prepare.sh', 'ios-ota', 'prepared'], calls)
            self.assertFalse(any('clone' in cmd for cmd in calls))

    def test_hermes(self):
        with self.assertRaisesRegex(ValueError, 'Hermes header'):
            a.hermes(b'_estimatedEnds fake', 'android', 'a' * 40)

    def test_actual_entry(self):
        script = b'<script src="/_expo/static/js/web/main.js"></script>'
        with self.assertRaisesRegex(ValueError, 'revision'):
            a.entry(script, lambda _: b'buildCommitSha:"' + b'b' * 40 + b'"', 'a' * 40, '/')
        with self.assertRaisesRegex(ValueError, 'Unexpected script'):
            a.entry(script.replace(b'main', b'../../old'), lambda _: b'', 'a' * 40, '/')

    def test_quick_web_manifest_order(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp) / 'artifact'
            root.mkdir()
            for name in ('.well-known', '_expo'):
                (root / name).write_bytes(b'original')
            manifest = root.parent / 'manifest.json'
            rows = main.inventory(root)[::-1]
            main.write(manifest, rows)
            seal = a.sha(manifest)
            self.assertTrue(main.artifact_matches(root, 'web', manifest))
            self.assertEqual(seal, a.sha(manifest))
            (root / '_expo').write_bytes(b'modified')
            self.assertFalse(main.artifact_matches(root, 'web', manifest))
            (root / '_expo').write_bytes(b'original')
            manifest.write_text(json.dumps(rows + rows[:1]))
            self.assertFalse(main.artifact_matches(root, 'web', manifest))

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

    def test_windows_installer_signature(self):
        import windows_update as update
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        key = Ed25519PrivateKey.generate()
        public = key.public_key()
        info = dict(buildNumber=20, version='0.5.0-win-native+abcdef123456',
                    installer=dict(url=update.TEST + 'setup.exe', bytes=100, sha256='a'*64))
        signed = update.sign(info, key, public)
        update.verify(json.loads(json.dumps(signed, indent=2)), public)
        for bad in [info, dict(signed, signature='invalid'), dict(signed, buildNumber=21),
                    dict(signed, installer=dict(info['installer'], sha256='b'*64)),
                    dict(signed, installer=dict(info['installer'], url='https://other.test/file.exe'))]:
            with self.assertRaisesRegex(ValueError, 'signature'):
                update.verify(bad, public)
        with self.assertRaisesRegex(ValueError, 'signature'):
            update.verify(signed, Ed25519PrivateKey.generate().public_key())

    def test_windows_trim_runtime(self):
        import runpy
        redundant = runpy.run_path(str(a.ROOT/'deploy/win-client-worker/trim-worker.py'))['redundant']
        for path in ['node_modules/test/README.md', 'node_modules/fastify/docs/guide.md',
                     'packages/happy-cli/scripts/__tests__/sample.test.ts', 'packages/happy-agent/dist/a.d.mts']:
            self.assertTrue(redundant(Path(path)))
        for path in ['node_modules/test/LICENSE.md', 'packages/happy-agent/skills/docs/README.md',
                     'packages/happy-cli/scripts/ripgrep_launcher.cjs', 'packages/happy-cli/tools/unpacked/ripgrep.node',
                     'node_modules/test/dist/production.js', 'packages/happy-cli/dist/daemon/automationMain.mjs']:
            self.assertFalse(redundant(Path(path)))

    def test_windows_downloads(self):
        pins = a.windows_downloads()
        self.assertEqual(len(pins), 3 if 'installer' in a.windows_release_info()[0] else 2)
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

    def test_windows_release_manifest(self):
        expected = a.windows_release_manifest_bytes()
        parsed = json.loads(expected.decode('utf-8'))
        self.assertIn('version', parsed)
        self.assertEqual(parsed.get('desktopVersion'), '0.1.0')
        self.assertIn('zip', parsed)
        self.assertGreater(parsed['buildNumber'], 0)
        for invalid in [None, True, 0, -1, 1.5, '1', 2**53]:
            with self.subTest(build=invalid), patch('artifacts.read', return_value=dict(parsed, buildNumber=invalid)):
                with self.assertRaisesRegex(ValueError, 'buildNumber'):
                    a.windows_release_manifest_bytes()
        with TemporaryDirectory() as tmp:
            p = Path(tmp) / 'release.json'
            with self.assertRaisesRegex(ValueError, 'Missing Windows release.json'):
                a.verify_windows_release_manifest(p)
            p.write_bytes(expected)
            a.verify_windows_release_manifest(p)
            legacy = dict(parsed)
            del legacy['buildNumber']
            p.write_bytes((json.dumps(legacy, indent=2) + '\n').encode())
            if parsed['version'] == '0.5.0-win-native+1e1f591a53e7':
                a.verify_windows_release_manifest(p)
            with patch('artifacts.windows_release_manifest_bytes', return_value=expected.replace(b'1e1f591a53e7', b'123456abcdef')):
                with self.assertRaisesRegex(ValueError, 'Windows release.json mismatch'):
                    a.verify_windows_release_manifest(p)
            p.write_bytes(expected.replace(b'0.1.0', b'9.9.9'))
            with self.assertRaisesRegex(ValueError, 'Windows release.json mismatch'):
                a.verify_windows_release_manifest(p)

    def test_symlink(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'escape').symlink_to(a.ROOT)
            for dev in (False, True):
                with self.assertRaises(ValueError):
                    main.inventory(root, dev)

    def test_windows_rebuild_plan(self):
        def init_repo(path, files):
            path.mkdir(parents=True)
            subprocess.run(['git', 'init', '-q', path], check=True)
            subprocess.run(['git', '-C', path, 'config', 'user.email', 't@example.com'], check=True)
            subprocess.run(['git', '-C', path, 'config', 'user.name', 'Test'], check=True)
            return commit_files(path, files, 'init')

        def commit_files(path, files, msg):
            for rel, content in files.items():
                f = path / rel
                f.parent.mkdir(parents=True, exist_ok=True)
                f.write_text(content)
            subprocess.run(['git', '-C', path, 'add', '.'], check=True)
            subprocess.run(['git', '-C', path, 'commit', '-q', '-m', msg], check=True)
            return a.output('git', '-C', path, 'rev-parse', 'HEAD')

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            happy = root / 'happy'
            peer = root / 'testloop'
            base_h = init_repo(happy, {
                'pnpm-lock.yaml': 'lock-v1\n',
                'docs/note.md': 'v1\n',
                'packages/happy-app/sources/sync/windowsRelease.json': '{"version":"old"}\n',
                'packages/happy-app/sources/app/(app)/connect-mobile.tsx': 'v1\n',
                'packages/happy-cli/src/daemon/run.ts': 'v1\n',
                'deploy/win-client-worker/scripts/install.ps1': 'v1\n',
                'patches/fix.cjs': 'v1\n',
            })
            base_p = init_repo(peer, {'src/windows-dot-task.ts': 'v1\n', 'README.md': 'v1\n'})
            lock = a.sha(happy / 'pnpm-lock.yaml')
            bfile = root / 'release.json'
            bfile.write_text(json.dumps(dict(target='windows', sourceSHA=base_h, testloop=base_p, lock=lock)))
            info = dict(version='0.5.0-win-native+' + base_h[:12])

            # Missing baseline fails safe to rebuild.
            self.assertEqual(
                a.windows_rebuild_plan(base_h, base_p, repo=happy, peer_repo=peer, baseline_file=root / 'missing.json')['reason'],
                'no_baseline',
            )
            # Docs, self-referential windowsRelease.json, and ordinary Web UI changes do not trigger a Windows rebuild.
            head_h = commit_files(happy, {
                'docs/note.md': 'v2\n',
                'packages/happy-app/sources/sync/windowsRelease.json': '{"version":"new"}\n',
                'packages/happy-app/sources/app/(app)/connect-mobile.tsx': 'v2\n',
            }, 'docs-and-web')
            head_p = commit_files(peer, {'README.md': 'v2\n'}, 'peer-docs')
            res = a.windows_rebuild_plan(head_h, head_p, repo=happy, peer_repo=peer, baseline_file=bfile,
                                         release_info=dict(version='0.5.0-win-native+' + '0' * 12))
            self.assertFalse(res['needed'])
            self.assertEqual(res['reason'], 'no_changes')
            self.assertTrue(res['metadataPending'])

            # Packaging, Worker/CLI, desktop shell, deps/patches, and peer TestLoop src still trigger rebuild.
            head_h = commit_files(happy, {
                'deploy/win-client-worker/scripts/install.ps1': 'v2\n',
                'deploy/win-desktop/build-win-desktop.sh': 'v2\n',
                'packages/happy-cli/src/daemon/run.ts': 'v2\n',
                'patches/fix.cjs': 'v2\n',
            }, 'happy-changes')
            head_p = commit_files(peer, {'src/windows-dot-task.ts': 'v2\n'}, 'peer-change')
            res = a.windows_rebuild_plan(head_h, head_p, repo=happy, peer_repo=peer, baseline_file=bfile, release_info=info)
            self.assertTrue(res['needed'])
            self.assertEqual(res['reason'], 'happy_and_peer_changed')
            self.assertEqual(res['categories'], ['deps-patches', 'desktop-shell', 'packaging', 'peer-testloop', 'worker-cli'])
            self.assertFalse(res['metadataPending'])

            # Non-ancestor baseline fails safe.
            (root / 'non-anc.json').write_text(json.dumps(dict(target='windows', sourceSHA=head_h, testloop=base_p, lock=lock)))
            res = a.windows_rebuild_plan(base_h, head_p, repo=happy, peer_repo=peer,
                                         baseline_file=root / 'non-anc.json', release_info=info)
            self.assertTrue(res['needed'])
            self.assertEqual(res['reason'], 'baseline_not_ancestor')

            # Lock hash mismatch triggers rebuild even when git diff has no file changes.
            bfile.write_text(json.dumps(dict(target='windows', sourceSHA=base_h, testloop=base_p, lock='0' * 64)))
            res = a.windows_rebuild_plan(base_h, base_p, repo=happy, peer_repo=peer, baseline_file=bfile, release_info=info)
            self.assertTrue(res['needed'])
            self.assertEqual(res['reason'], 'lock_changed')

    def test_launch_8989_workspace_boundary(self):
        import importlib.util
        import os
        spec = importlib.util.spec_from_file_location('launch_8989', a.ROOT / 'scripts/release/launch-8989.py')
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        with TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            allowed = base / 'allowed'
            evil_prefix = base / 'allowed-evil'
            valid_ws = allowed / 'happy'
            (valid_ws / 'packages/happy-app').mkdir(parents=True)
            (valid_ws / 'packages/happy-app/package.json').write_text('{"name":"happy-app"}\n')
            (valid_ws / 'patches').mkdir(parents=True)
            (valid_ws / 'patches/verify.cjs').write_text('process.exit(0);\n')
            (valid_ws / 'pnpm-lock.yaml').write_text('lock: 1\n')
            (evil_prefix / 'packages/happy-app').mkdir(parents=True)
            (evil_prefix / 'packages/happy-app/package.json').write_text('{"name":"evil"}\n')
            (evil_prefix / 'patches').mkdir(parents=True)
            (evil_prefix / 'patches/verify.cjs').write_text('process.exit(0);\n')
            (evil_prefix / 'pnpm-lock.yaml').write_text('lock: 1\n')
            escape_link = allowed / 'escape'
            escape_link.symlink_to(evil_prefix)
            with patch.dict(os.environ, {'HAPPY_DEV_8989_ALLOWED_ROOT': str(allowed)}):
                self.assertEqual(mod._validate_workspace(valid_ws), valid_ws)
                with self.assertRaises(ValueError):
                    mod._validate_workspace(evil_prefix)
                with self.assertRaises(ValueError):
                    mod._validate_workspace(escape_link)
                with self.assertRaises((ValueError, FileNotFoundError)):
                    mod._validate_workspace(allowed / 'missing-ws')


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
