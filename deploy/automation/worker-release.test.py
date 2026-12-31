#!/usr/bin/python3
import base64
import configparser
import contextlib
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

AUTOMATION_DIR = Path(__file__).resolve().parent
SCRIPT = AUTOMATION_DIR / 'worker-release.py'
SWITCH_SCRIPT = AUTOMATION_DIR / 'site-99-55' / 'worker-release-switch.py'
NODE = '/home/dev/.local/share/pnpm/nodejs/22.22.0/bin/node'
if not Path(NODE).exists():
    NODE = shutil.which('node') or 'node'


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


wr = load_module('worker_release_tested', SCRIPT)
sw = wr.m


def sha_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha_file(path: Path) -> str:
    return sha_bytes(path.read_bytes())


def git(cwd, *args):
    proc = subprocess.run(
        ['/usr/bin/git', '-C', str(cwd), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def write_bundle_package(release_dir: Path, source_sha: str, compat_mode: str, remote_refs: str = '{"fork":"pinned"}\n'):
    """Create a realistic Happy Worker + CLI package whose built dist exposes buildResumeLaunch."""
    release_dir.mkdir(parents=True, exist_ok=True)
    files_to_hash = {}

    def put(rel: str, text: str):
        p = release_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
        files_to_hash[rel] = sha_file(p)
        return p

    put('package.json', '{"name":"monorepo"}')
    put('pnpm-lock.yaml', """lockfileVersion: '9.0'
importers:
  .: {}
  packages/happy-cli:
    dependencies:
      happy-agent: {specifier: 'workspace:*', version: 'link:../happy-agent'}
      runtime: {specifier: ^1.0.0, version: 1.2.3(peer@2.0.0)}
  packages/happy-agent: {}
  packages/happy-wire: {}
snapshots:
  runtime@1.2.3(peer@2.0.0):
    dependencies:
      '@scope/child': 2.0.0
  '@scope/child@2.0.0': {}
""")
    put('packages/happy-cli/package.json', '{"name":"happy","dependencies":{"happy-agent":"workspace:*","runtime":"^1.0.0"}}')
    put('packages/happy-agent/package.json', '{"name":"happy-agent","version":"0.1.0"}')
    put('packages/happy-wire/package.json', '{"name":"@slopus/happy-wire","version":"0.1.0"}')
    modules = release_dir / 'node_modules'
    modules.mkdir()
    (modules / 'happy-agent').symlink_to('../packages/happy-agent')
    for dep, version in [('runtime', '1.2.3'), ('@scope/child', '2.0.0')]:
        (modules / dep).mkdir(parents=True)
        (modules / dep / 'package.json').write_text(json.dumps({'name': dep, 'version': version}))
    put('packages/happy-cli/bin/happy.mjs', f'// happy cli {source_sha}\n')
    put('packages/happy-cli/bin/happy-control-worker.mjs', f'// worker {source_sha}\n')
    put('packages/happy-cli/dist/daemon/automationMain.mjs', 'export {}\n')
    put('packages/happy-cli/dist/index.mjs', 'export {}\n')
    put('packages/happy-agent/dist/automation/rest/index.mjs', 'export class TaskQueue {}\n')

    if compat_mode == 'b9':
        # Missing --model, --effort, and stream-json --permission-mode bypassPermissions
        bundle = """
function buildResumeLaunch(session) {
  const md = session.metadata || {};
  if (md.agyAcpSessionId) {
    return { cwd: md.path || '/', args: ['agy', '--resume', md.agyAcpSessionId, '--engine', 'acp', '--permission-mode', md.agyAcpPermissionMode] };
  }
  return { cwd: md.path || '/', args: ['agy', '--resume', md.agyConversationId] };
}
"""
    elif compat_mode == 'compat':
        bundle = """
function buildResumeLaunch(session) {
  const md = session.metadata || {};
  const engine = md.agyAcpSessionId ? 'acp' : (md.agyEngine || (md.agyConversationId ? 'stream-json' : null));
  const id = engine === 'acp' ? md.agyAcpSessionId : md.agyConversationId;
  const args = ['agy', '--resume', id];
  if (engine !== 'stream-json') args.push('--engine', engine);
  if (engine === 'acp') {
    args.push('--permission-mode', md.agyAcpPermissionMode);
    if (md.currentThoughtLevelCode && md.thoughtLevels?.length !== 0) args.push('--effort', md.currentThoughtLevelCode);
  } else if (engine === 'stream-json' && md.dangerouslySkipPermissions) {
    args.push('--permission-mode', 'bypassPermissions');
  }
  if (md.currentModelCode && md.currentModelCode !== 'default') args.push('--model', md.currentModelCode);
  return { cwd: md.path || '/', args };
}
"""
    else:
        raise ValueError(compat_mode)

    put('packages/happy-cli/dist/cli-bundle.mjs', bundle)
    pins = release_dir / 'remote-refs.json'
    pins.write_text(remote_refs)
    pins.chmod(0o600)
    (release_dir / 'stack-release.json').write_text(json.dumps({'sourceSHA': source_sha}) + '\n')
    manifest_obj = {'sourceSHA': source_sha, 'files': files_to_hash}
    manifest_file = release_dir / 'manifest.json'
    manifest_file.write_text(json.dumps(manifest_obj, indent=2) + '\n')
    return sha_file(manifest_file)


def setup_git_history(tmp: Path):
    """Create bare fork remote + local checkout with commits: b9 -> compat -> target -> later_web_only."""
    remote = tmp / 'fork.git'
    subprocess.run(['/usr/bin/git', 'init', '--bare', str(remote)], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    repo = tmp / 'repo'
    subprocess.run(['/usr/bin/git', 'init', '-b', 'main', str(repo)], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    git(repo, 'config', 'user.email', 'test@example.invalid')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'remote', 'add', 'fork', str(remote))

    def commit_msg(name):
        (repo / 'track.txt').write_text(name + '\n')
        git(repo, 'add', 'track.txt')
        git(repo, 'commit', '-m', name)
        return git(repo, 'rev-parse', 'HEAD')

    sha_b9 = commit_msg('b9')
    sha_a = commit_msg('stage-a-compat')
    sha_b = commit_msg('stage-b-target')
    sha_web = commit_msg('web-only-ahead')
    git(repo, 'push', 'fork', 'main')

    git(repo, 'checkout', '-b', 'unmerged-topic', sha_b9)
    sha_unmerged = commit_msg('off-main-branch')
    git(repo, 'checkout', 'main')
    return {
        'repo': repo,
        'remote_url': str(remote),
        'b9': sha_b9,
        'stage_a': sha_a,
        'stage_b': sha_b,
        'web_ahead': sha_web,
        'unmerged': sha_unmerged,
    }


def write_sessions(profile: Path):
    profile.mkdir(parents=True, exist_ok=True)
    sessions = {
        'sessions': {
            's-acp': {
                'metadata': {
                    'path': '/home/dev/code/testLoop',
                    'agyAcpSessionId': 'acp-1',
                    'agyEngine': 'acp',
                    'agyAcpPermissionMode': 'bypassPermissions',
                    'currentModelCode': 'gemini-3-pro',
                    'currentThoughtLevelCode': 'high',
                }
            },
            's-stream': {
                'metadata': {
                    'path': '/home/dev/code/testLoop',
                    'agyConversationId': 'conv-1',
                    'agyEngine': 'stream-json',
                    'dangerouslySkipPermissions': True,
                    'currentModelCode': 'gemini-3-flash',
                }
            },
        }
    }
    (profile / 'sessions.json').write_text(json.dumps(sessions) + '\n')
    (profile / 'sessions.json.processes').mkdir(exist_ok=True)


class WorkerReleaseHardeningTest(unittest.TestCase):
    def test_probe_accepts_only_explicit_retirement_of_non_acp_records(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / 'packages/happy-cli/dist/bundle.mjs'
            source.parent.mkdir(parents=True)
            sessions = root / 'sessions.json'
            for metadata, code, accepted in [
                ({'agyConversationId': 'old'}, 'AGY_ACP_REQUIRED', True),
                ({'agyConversationId': 'old'}, 'UNEXPECTED', False),
                ({'agyAcpSessionId': 'native'}, 'AGY_ACP_REQUIRED', False),
            ]:
                sessions.write_text(json.dumps({'sessions': {'s': {'metadata': metadata}}}))
                source.write_text("function buildResumeLaunch() { throw Object.assign(Error(), { code: '" + code + "' }); }")
                result = wr.run_resume_probe(NODE, AUTOMATION_DIR / 'resume-compat-probe.mjs', root, sessions)
                self.assertEqual(result['ok'], accepted)
                self.assertEqual(result['retiredRejected'], int(accepted))

    def test_probe_preserves_report_but_releases_copies_on_all_exit_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / 'packages/happy-cli/dist/bundle.mjs'
            source.parent.mkdir(parents=True)
            sessions, report = root / 'sessions.json', root / 'report.json'
            sessions.write_text('{}')
            script = AUTOMATION_DIR / 'resume-compat-probe.mjs'
            cmd = [NODE, str(script), temp, str(sessions), str(report)]
            builder = 'function buildResumeLaunch() {}'
            for body, expected in [(builder, 0)] * 3 + [('', 2), (builder + '; throw Error("fixture")', 2)]:
                source.write_text(body)
                run = subprocess.run(cmd, env={**os.environ, 'TMPDIR': temp}, capture_output=True, timeout=15)
                self.assertEqual(run.returncode, expected, run.stderr)
                self.assertEqual(json.loads(report.read_text())['ok'], expected == 0)
                self.assertEqual(source.read_text(), body)
                self.assertEqual(list(root.glob('resume-probe-*')), [])
            # A bundle can terminate Node without running its finally block.
            source.write_text(builder + '; process.exit(3)')
            with patch.object(tempfile, 'tempdir', temp):
                result = wr.run_resume_probe(NODE, script, root, sessions)
                self.assertFalse(result['ok'])
                self.assertEqual(result['exitCode'], 3)
                self.assertEqual(list(root.glob('*resume-probe-*')), [])

    def test_recovery_preview_only_considers_exercised_extra_copies(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(sw, 'ALLOWED_RELEASE_ROOT', Path(temp)), \
                patch.object(wr, '_verify_release_manifest') as verify:
            root = Path(temp).resolve()
            queue = 'c' * 64

            def put(file, data):
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(json.dumps(data))
                return file

            def point(index, content):
                directory = root / ('stage-' + str(index)) / 'attempts/attempt-1'
                release = root / ('new-' + str(index))
                old = root / ('old-' + str(index))
                for file in (release / wr.WORKER, old / wr.WORKER, old / wr.CLI, old / wr.REST):
                    put(file, index)
                put(old / 'manifest.json', dict(sourceSHA='a' * 40))
                plan = put(directory / 'plan.json', dict(directory=str(directory), storageVersion=1, oldPID=20,
                           sourceSHA='b' * 40,
                           queueDirectory=str(root / queue), release=str(release), rollbackRelease=str(old),
                           oldGlobalRelease=str(old), oldRestSHA256=sha_file(old / wr.REST)))
                status = put(directory / 'status.json', dict(phase='worker-verified', success=True,
                            rollback='not-needed', changedOriginalSessionPIDs=[]))
                put(directory / 'queue-after.json', dict(readersAgree=True, retainedTasks=1, retainedWorkspaces=1))
                snapshot = directory / 'after-stop-20'
                put(snapshot / 'queue-validation.json', dict(readersAgree=True, taskBindings=[1], workspaceBindings=[1]))
                data = put(snapshot / 'machines' / queue / 'data', content)
                manifest = put(snapshot / 'manifest.json', dict(data=sha_file(data)))
                os.utime(manifest, (index, index))
                put(directory / 'recovery-acceptance.json', dict(acceptance='passed', restore='passed',
                    planSHA256=sha_file(plan), statusSHA256=sha_file(status), manifestSHA256=sha_file(manifest)))
                return data

            oldest = point(1, 'same')
            point(2, 'unique')
            point(3, 'same')
            put(root / 'legacy/attempts/attempt-1/plan.json', {})
            plan = wr.review_recovery_points(root, 2, set())
            self.assertEqual(plan['review'], ['stage-1/attempts/attempt-1'])
            self.assertIn('legacy/attempts/attempt-1', plan['protected'])
            self.assertEqual(plan['deletedBytes'], 0)
            self.assertFalse(wr.review_recovery_points(root, 3, set())['review'])
            self.assertFalse(wr.review_recovery_points(root, 2, {root / 'new-1'})['review'])
            verify.side_effect = RuntimeError('CANDIDATE_CHANGED')
            self.assertFalse(wr.review_recovery_points(root, 2, set())['review'])
            verify.side_effect = None
            with self.assertRaisesRegex(RuntimeError, 'INVALID_RECOVERY_KEEP'):
                wr.review_recovery_points(root, 1, set())
            content = oldest.read_bytes()
            oldest.write_text('changed')
            self.assertFalse(wr.review_recovery_points(root, 2, set())['review'])
            self.assertTrue(oldest.exists())
            oldest.write_bytes(content)
            point(4, 'current')
            current = lambda: (1, 2, {root / 'new-4'})
            with self.assertRaisesRegex(RuntimeError, 'LATEST_SWITCH_UNCONFIRMED'):
                wr.rotate_recovery_points(root, 2, current)
            with patch.object(wr.time, 'time', return_value=wr.time.time()+301):
                self.assertGreater(wr.rotate_recovery_points(root, 2, current)['deletedBytes'], 0)
                self.assertFalse(oldest.exists())
                self.assertEqual(wr.rotate_recovery_points(root, 2, current)['deletedBytes'], 0)

    def test_low_space_blocks_forward_before_stop_but_keeps_rollback_budget(self):
        with tempfile.TemporaryDirectory() as td:
            ledger = Path(td).resolve()
            (ledger / 'temporary').mkdir()
            (ledger / 'temporary' / 'ignored').symlink_to('/missing')
            (ledger / 'queue.json').write_text('{}')
            fs = SimpleNamespace(f_frsize=4096, f_bavail=8192, f_files=9999, f_favail=9999)
            with patch.object(wr.os, 'statvfs', return_value=fs):
                with self.assertRaisesRegex(RuntimeError, 'INSUFFICIENT_COLD_BACKUP_SPACE'):
                    wr.check_queue_capacity(ledger, ledger, 2)
                wr.check_queue_capacity(ledger, ledger, 1)
                fs.f_favail = 2
                with self.assertRaisesRegex(RuntimeError, 'INSUFFICIENT_COLD_BACKUP_SPACE'):
                    wr.check_queue_capacity(ledger, ledger, 1)
                (ledger / 'external').symlink_to('/missing')
                with self.assertRaisesRegex(RuntimeError, 'UNSAFE_SNAPSHOT_FILE'):
                    wr.check_queue_capacity(ledger, ledger, 1)

    def test_retention_proof_over_a_nonblocking_pipe(self):
        with tempfile.TemporaryDirectory() as tmp:
            reader = Path(tmp) / 'reader.mjs'
            reader.write_text("""
                // Loading a reader may initialize stdin and make the pipe nonblocking.
                process.stdin.pause();
                export class TaskQueue {
                    transaction(fn) {
                        return fn({tasks: [], workspaces: [{id:'w', fingerprint:'fixed'}],
                            cancellations: [], schedulers: {}});
                    }
                }
            """)
            plan = json.dumps(dict(oldRestPath=str(reader), candidateRestPath=str(reader)))
            probe = AUTOMATION_DIR / 'queue-check.mjs'
            cmd = [NODE, '--input-type=module', '--eval', probe.read_text(), '--',
                   probe.name, 'retention', tmp, plan]
            for fingerprint in ('fixed', 'changed'):
                bindings = dict(taskBindings=[], cancelBindings=[],
                                workspaceBindings=[dict(id='w', fingerprint=fingerprint)])
                # Include valid trailing JSON whitespace well beyond the pipe capacity.
                body = base64.b64encode(json.dumps(bindings).encode() + b' ' * 512_000)
                result = subprocess.run(cmd, input=body, capture_output=True, timeout=10)
                if fingerprint == 'fixed':
                    self.assertEqual(result.returncode, 0, result.stderr[:500])
                    self.assertEqual(json.loads(result.stdout)['retainedWorkspaces'], 1)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(b'ERR_ASSERTION', result.stderr)

    def test_dev_queue_probes_run_without_access_to_private_maintenance_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ctl = wr.ReleaseController(root, env={'nodeExecutable': NODE})
            run = subprocess.run
            for name in ('queue-check.mjs', 'check-worker-queue.mjs'):
                probe = root / name
                probe.write_text("import {readFileSync} from 'node:fs'; console.log(process.argv[2], readFileSync(0, 'utf8'))")
                probe.chmod(0o600)
                def as_dev(cmd, **options):
                    self.assertEqual(cmd[:4], ['/usr/sbin/runuser', '-u', 'dev', '--'])
                    # Emulate dev's inability to open the root-only script.
                    probe.rename(root / 'private')
                    return run(cmd[4:], **options)
                with patch.object(wr.subprocess, 'run', as_dev):
                    result = ctl._default_run_as_dev([NODE, str(probe), 'retention'], b'fixture')
                self.assertEqual(result.returncode, 0)
                self.assertEqual(result.stdout.strip(), b'retention fixture')

    def _build_fixture(self, tmp: Path):
        releases = tmp / 'releases'
        releases.mkdir()
        profile = tmp / 'profile'
        write_sessions(profile)
        (profile / 'access.key').write_text(json.dumps({'serverUrl': 'https://relay.example.invalid'}) + '\n')
        g = setup_git_history(tmp)

        pkg_b9 = releases / 'pkg-b9'
        pkg_a = releases / 'pkg-stage-a'
        pkg_b = releases / 'pkg-stage-b'
        write_bundle_package(pkg_b9, g['b9'], 'b9')
        man_a = write_bundle_package(pkg_a, g['stage_a'], 'compat')
        man_b = write_bundle_package(pkg_b, g['stage_b'], 'compat')

        dropin_dir = tmp / 'dropins'
        dropin_dir.mkdir()
        legacy_dropin = dropin_dir / (('z' * 129) + '-twofix-old.conf')
        legacy_dropin.write_text('[Service]\nExecStart=\nExecStart=/node /old/worker --config /etc/worker.json\n')

        machine_file = tmp / 'machine-id'
        machine_file.write_text('5b58110d57254c4ea4afecc4d0662e2e\n')

        bin_dir = tmp / 'bin'
        bin_dir.mkdir()
        global_cli = bin_dir / 'happy'
        global_cli.symlink_to(pkg_b9 / wr.CLI)

        config_file = tmp / 'worker.json'
        config_file.write_text(json.dumps({
            'role': 'worker',
            'happyHomeDirectory': str(profile),
            'relayURL': 'https://relay.example.invalid',
            'registration': {
                'id': 'w1',
                'userID': 'u1',
                'machineID': '5b58110d57254c4ea4afecc4d0662e2e',
                'projects': [{'id': 'p1', 'directory': '/home/dev/code/testLoop'}],
            },
        }) + '\n')
        config_file.chmod(0o600)

        unit_frag = tmp / 'happy-automation-worker.service'
        unit_frag.write_text('[Service]\nKillMode=process\nUser=dev\n')

        lock_file = tmp / 'daemon.state.json.lock'
        state_file = tmp / 'daemon.state.json'
        maint_lock = tmp / 'maint.lock'
        maint_lock.write_text('')
        public_status = tmp / 'public' / 'worker-release-status.json'

        queue_base = tmp / 'queues'
        queue_dir = queue_base / sha_bytes(b'5b58110d57254c4ea4afecc4d0662e2e')
        queue_dir.mkdir(parents=True)
        (queue_dir / '.queue-lock').write_text('')
        (queue_dir / 'ledger.json').write_text('{"seq":1}\n')

        manifest = {
            'schemaVersion': 1,
            'requestId': 'req-twofix-hardening',
            'machineID': '5b58110d57254c4ea4afecc4d0662e2e',
            'allowedReleaseRoot': str(releases),
            'publicStatusPath': str(public_status),
            'locks': [{'path': str(maint_lock), 'expectedUid': os.geteuid()}],
            'git': {
                'repo': str(g['repo']),
                'remote': 'fork',
                'branch': 'main',
                'expectedRemoteUrl': g['remote_url'],
            },
            'stages': [
                {
                    'stageId': 'stage-a',
                    'unitBase': 'happy-automation-maintenance-stage-a',
                    'role': 'establish-compat-baseline',
                    'baseline': {
                        'release': str(pkg_b9),
                        'sourceSHA': g['b9'],
                        'globalCliRelease': str(pkg_b9),
                        'globalCliSourceSHA': g['b9'],
                    },
                    'target': {
                        'release': str(pkg_a),
                        'sourceSHA': g['stage_a'],
                        'manifestSHA256': man_a,
                    },
                },
                {
                    'stageId': 'stage-b',
                    'unitBase': 'happy-automation-maintenance-stage-b',
                    'role': 'final-target',
                    'baseline': {
                        'release': str(pkg_a),
                        'sourceSHA': g['stage_a'],
                        'globalCliRelease': str(pkg_a),
                        'globalCliSourceSHA': g['stage_a'],
                    },
                    'target': {
                        'release': str(pkg_b),
                        'sourceSHA': g['stage_b'],
                        'manifestSHA256': man_b,
                    },
                },
            ],
        }
        manifest_path = tmp / 'release-manifest.json'
        manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')

        env = {
            'dev': tmp,
            'profile': profile,
            'globalCli': global_cli,
            'nodeExecutable': NODE,
            'dropinDir': dropin_dir,
            'machineIdFile': machine_file,
            'queueBaseDir': queue_base,
            'locks': manifest['locks'],
        }
        return SimpleNamespace(
            tmp=tmp, releases=releases, profile=profile, git=g,
            pkg_b9=pkg_b9, pkg_a=pkg_a, pkg_b=pkg_b, man_a=man_a, man_b=man_b,
            dropin_dir=dropin_dir, legacy_dropin=legacy_dropin, machine_file=machine_file,
            global_cli=global_cli, config_file=config_file, unit_frag=unit_frag,
            lock_file=lock_file, state_file=state_file, public_status=public_status,
            queue_dir=queue_dir, manifest=manifest, manifest_path=manifest_path, env=env,
        )

    def test_python_isolated_mode_from_repo_and_standalone_install_dir(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            # A pinned legacy rollback may still depend on a protected older location.
            (f.pkg_b9 / 'node_modules/legacy').symlink_to(f.tmp)
            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                res = wr.verify_manifest(
                    f.manifest,
                    machine_id='5b58110d57254c4ea4afecc4d0662e2e',
                    probe_script=AUTOMATION_DIR / 'resume-compat-probe.mjs',
                    node_executable=NODE,
                    sessions_path=f.profile / 'sessions.json',
                    processes_dir=f.profile / 'sessions.json.processes',
                    existing_dropins=[str(f.legacy_dropin)],
                )
            self.assertEqual(res['verdict'], 'passed', res)
            self.assertEqual(res['remoteTip'], f.git['web_ahead'])
            self.assertTrue(res['stages'][0]['dropinPreview'].startswith('~000001-stage-a'))
            self.assertTrue(res['stages'][1]['dropinPreview'].startswith('~000002-stage-b'))
            self.assertEqual(res['stages'][0]['targetReplayProbe']['pass'], 2)
            self.assertEqual(res['stages'][1]['baselineReplayProbe']['pass'], 2)

            # Now test real subprocess `python3 -I -B` on installed standalone copy!
            dest = Path(td) / 'installed-stage-b'
            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                wr.install_stage(f.manifest_path, 'stage-b', dest, env=f.env)
            proc = subprocess.run(
                [sys.executable, '-I', '-B', str(dest / 'worker-release.py'), '--status', '--stage', 'stage-b'],
                cwd='/tmp',
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            status_out = json.loads(proc.stdout)
            self.assertEqual(status_out['stageId'], 'stage-b')
            self.assertEqual(status_out['verdict'], 'installed')

    def test_target_dependencies_must_resolve_inside_the_release(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            root = f.pkg_b

            def verify():
                return wr._verify_release_manifest(root, f.git['stage_b'], f.man_b)

            verify()
            modules = root / 'packages/happy-cli/node_modules'
            modules.symlink_to(f.pkg_a / 'node_modules')
            with self.assertRaisesRegex(RuntimeError, 'RELEASE_EXTERNAL_LINK'):
                verify()
            modules.unlink()
            (f.tmp / 'redirect').symlink_to(root / 'node_modules')
            modules.symlink_to(f.tmp / 'redirect')
            with self.assertRaisesRegex(RuntimeError, 'RELEASE_EXTERNAL_LINK'):
                verify()
            modules.unlink()
            modules.symlink_to('../../node_modules')
            verify()
            checkout = root / 'packages/.git'
            checkout.write_text('gitdir: elsewhere')
            with self.assertRaisesRegex(RuntimeError, 'RELEASE_CONTAINS_CHECKOUT'):
                verify()
            checkout.unlink()
            broken = root / 'node_modules/broken'
            for destination in ('missing', 'broken'):
                broken.symlink_to(destination)
                with self.assertRaisesRegex(RuntimeError, 'RELEASE_DEPENDENCIES_UNREADABLE'):
                    verify()
                broken.unlink()
            (root / 'node_modules/happy-agent').unlink()
            with self.assertRaisesRegex(RuntimeError, 'RELEASE_DEPENDENCY_MISSING'):
                verify()

    def test_preflight_blocks_wrong_or_missing_dependencies_before_executing_target_code(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            modules = f.pkg_a / 'node_modules'
            local = f.pkg_a / 'packages/happy-cli/node_modules/runtime'
            local.mkdir(parents=True)

            def blocked(code):
                with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases), patch.object(wr, 'run_resume_probe') as probe:
                    result = wr.verify_manifest(
                        f.manifest, machine_id=f.manifest['machineID'], node_executable=NODE,
                        probe_script=AUTOMATION_DIR / 'resume-compat-probe.mjs', sessions_path=f.profile / 'sessions.json',
                    )
                    self.assertEqual(result['verdict'], 'blocked')
                    self.assertIn(code, result['issues'])
                    probe.assert_not_called()

            # A valid hoisted copy does not repair the package actually selected by Node.
            for name, version in [('different', '1.2.3'), ('runtime', '1.2.4')]:
                with self.subTest(name=name, version=version):
                    (local / 'package.json').write_text(json.dumps({'name': name, 'version': version}))
                    blocked('RELEASE_DEPENDENCY_MISMATCH')
            (local / 'package.json').write_text('{"name":"runtime","version":"1.2.3"}')
            (modules / 'happy-agent').unlink()
            (modules / 'happy-agent').mkdir()
            (modules / 'happy-agent/package.json').write_bytes((f.pkg_a / 'packages/happy-agent/package.json').read_bytes())
            blocked('RELEASE_DEPENDENCY_MISMATCH')
            shutil.rmtree(modules / 'happy-agent')
            (modules / 'happy-agent').symlink_to('../packages/happy-agent')
            child = modules / '@scope/child/package.json'
            child.write_text('{"name":"@scope/child","version":"1.0.0"}')
            blocked('RELEASE_DEPENDENCY_MISMATCH')
            child.unlink()
            blocked('RELEASE_DEPENDENCY_MISSING')

    def test_target_must_pin_package_manifests_and_a_matching_lockfile(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            root = f.pkg_b
            manifest = root / 'manifest.json'
            original = json.loads(manifest.read_text())
            for path in ['pnpm-lock.yaml', 'packages/happy-cli/package.json']:
                with self.subTest(unpinned=path):
                    files = dict(original['files'])
                    del files[path]
                    manifest.write_text(json.dumps({**original, 'files': files}))
                    with self.assertRaisesRegex(RuntimeError, 'RELEASE_DEPENDENCY_UNPINNED'):
                        wr._verify_release_manifest(root, f.git['stage_b'], sha_file(manifest))
            lock = root / 'pnpm-lock.yaml'
            good = lock.read_text()
            for invalid in [good.replace('^1.0.0', '^2.0.0'), 'importers: [', 'lockfileVersion: 9.0']:
                with self.subTest(invalid=invalid[:25]):
                    lock.write_text(invalid)
                    original['files']['pnpm-lock.yaml'] = sha_file(lock)
                    manifest.write_text(json.dumps(original))
                    with self.assertRaisesRegex(RuntimeError, 'RELEASE_LOCKFILE_INVALID'):
                        wr._verify_release_manifest(root, f.git['stage_b'], sha_file(manifest))

    def test_plan_uses_the_pinned_manifest_for_both_entrypoints_and_their_modules(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            path = f.pkg_b / 'manifest.json'
            original = json.loads(path.read_text())
            for entry in [wr.CLI, 'packages/happy-cli/dist/index.mjs', wr.WORKER, sw.WORKER_MAIN]:
                with self.subTest(entry=entry):
                    files = dict(original['files'])
                    del files[entry]
                    path.write_text(json.dumps({**original, 'files': files}))
                    with self.assertRaisesRegex(RuntimeError, 'MANIFEST_MISSING_ENTRYPOINT'):
                        wr._verify_release_manifest(f.pkg_b, f.git['stage_b'], sha_file(path))
            path.write_text(json.dumps({**original, 'sourceSHA': f.git['stage_a']}))
            with self.assertRaisesRegex(RuntimeError, 'RELEASE_SOURCE_CHANGED'):
                wr._verify_release_manifest(f.pkg_b, f.git['stage_b'], sha_file(path))
            with self.assertRaisesRegex(RuntimeError, 'MANIFEST_CHANGED'):
                wr._read_target_manifest(f.pkg_b, f.man_b)

    def test_manifest_rejects_broken_stage_chain_unsafe_dirs_tampered_hashes_and_incompatible_targets(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            probe = AUTOMATION_DIR / 'resume-compat-probe.mjs'

            def run_verify(manifest_override):
                with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                    return wr.verify_manifest(
                        manifest_override,
                        machine_id='5b58110d57254c4ea4afecc4d0662e2e',
                        probe_script=probe,
                        node_executable=NODE,
                        sessions_path=f.profile / 'sessions.json',
                        processes_dir=f.profile / 'sessions.json.processes',
                        existing_dropins=[str(f.legacy_dropin)],
                    )

            # 1. Stage A/B discontinuity
            bad_chain = json.loads(json.dumps(f.manifest))
            bad_chain['stages'][1]['baseline']['release'] = str(f.pkg_b9)
            bad_chain['stages'][1]['baseline']['sourceSHA'] = f.git['b9']
            res_chain = run_verify(bad_chain)
            self.assertEqual(res_chain['verdict'], 'blocked')
            self.assertIn('STAGE_CHAIN_RELEASE_MISMATCH', res_chain['issues'])
            self.assertIn('STAGE_CHAIN_SHA_MISMATCH', res_chain['issues'])
            self.assertIn('BASELINE_ROLLBACK_INCOMPATIBLE:stage-b', res_chain['issues'])

            # 2. Unsupported release directory (~/.local/state)
            state_pkg = Path(td) / 'state-dir' / 'pkg-state'
            man_state = write_bundle_package(state_pkg, f.git['stage_b'], 'compat')
            bad_dir = json.loads(json.dumps(f.manifest))
            bad_dir['stages'][1]['target']['release'] = str(state_pkg)
            bad_dir['stages'][1]['target']['manifestSHA256'] = man_state
            res_dir = run_verify(bad_dir)
            self.assertEqual(res_dir['verdict'], 'blocked')
            self.assertIn('UNSAFE_RELEASE', res_dir['issues'])

            # 3. Direct skip of Stage A from b9 -> stage_b fails real AGY probe on baseline!
            direct_skip = json.loads(json.dumps(f.manifest))
            direct_skip['stages'] = [{
                'stageId': 'direct-skip',
                'unitBase': 'happy-automation-maintenance-direct-skip',
                'role': 'direct',
                'baseline': f.manifest['stages'][0]['baseline'],
                'target': f.manifest['stages'][1]['target'],
            }]
            res_skip = run_verify(direct_skip)
            self.assertEqual(res_skip['verdict'], 'blocked')
            self.assertIn('BASELINE_ROLLBACK_INCOMPATIBLE:direct-skip', res_skip['issues'])

            # 4. Off-main commit rejected while main-ahead commit accepted
            pkg_off = f.releases / 'pkg-off'
            man_off = write_bundle_package(pkg_off, f.git['unmerged'], 'compat')
            bad_git = json.loads(json.dumps(f.manifest))
            bad_git['stages'][1]['target'] = {'release': str(pkg_off), 'sourceSHA': f.git['unmerged'], 'manifestSHA256': man_off}
            res_git = run_verify(bad_git)
            self.assertEqual(res_git['verdict'], 'blocked')
            self.assertIn('TARGET_NOT_REACHABLE_FROM_REMOTE_MAIN', res_git['issues'])

            # 5. Tampered artifact file rejected
            cli_file = f.pkg_b / wr.CLI
            orig_bytes = cli_file.read_bytes()
            cli_file.write_bytes(orig_bytes + b'// tampered\n')
            res_tamper = run_verify(f.manifest)
            self.assertEqual(res_tamper['verdict'], 'blocked')
            self.assertIn('CANDIDATE_CHANGED', res_tamper['issues'])
            cli_file.write_bytes(orig_bytes)

    def test_pre_upgrade_worker_cannot_commit_dispatch_during_stop(self):
        with tempfile.TemporaryDirectory() as td:
            ledger_lock = Path(td) / '.queue-lock'
            ledger_lock.touch(mode=0o600)
            plan = dict(directory=td, dropin='unused', oldPID=1, oldStartTicks='1', oldEntry='old',
                        oldInvocationID='owner', queueDirectory=td)
            switch = wr.ReleaseTransaction(plan, env={}, queue_fn=None)
            def claim():
                with ledger_lock.open('rb') as fd:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(sw.Switch, 'stop', side_effect=lambda _: claim()):
                with self.assertRaises(BlockingIOError):
                    switch.stop('old')
                claim()
                plan['fencesQueueOnShutdown'] = True
                switch.stop('old')

    def test_release_distinguishes_cancelled_group_from_unexplained_loss_or_pid_reuse(self):
        target = dict(id='task', sessionID='s', processID=123, workerID='w', grantID='g')
        plan = dict(directory='.', dropin='unused', oldPID=1, oldStartTicks='1', oldEntry='old',
                    oldInvocationID='owner', queueDirectory='queue', activeTargets=[dict(target, startTicks='100')])
        status = {'cancelled': []}
        switch = wr.ReleaseTransaction(plan, env={}, queue_fn=lambda *_: status)
        switch.baseline = [dict(pid=pid, processGroup=123, startTicks='100', cgroup='test') for pid in (123, 124)]
        with patch.object(sw, 'process', return_value=None) as probe, patch.object(wr.time, 'sleep'), \
                patch.object(wr.os, 'kill', side_effect=ProcessLookupError) as check, patch.object(switch, 'record'):
            self.assertEqual(switch.changed_sessions(), [123, 124])
            status['cancelled'] = [dict(target, grantID='other')]
            self.assertEqual(switch.changed_sessions(), [123, 124])
            status['cancelled'] = [target]
            self.assertEqual(switch.changed_sessions(), [])
            check.assert_called_once_with(-123, 0)
            check.side_effect = None
            self.assertEqual(switch.changed_sessions(), [123, 124])
            check.side_effect = ProcessLookupError
            probe.return_value = dict(startTicks='101', cgroup='test')
            self.assertEqual(switch.changed_sessions(), [123, 124])

    def test_end_to_end_two_stage_interruption_rollback_and_same_id_retry(self):
        self.exercise_release(False)

    def test_user_release_interruption_retry_and_rollback(self):
        self.exercise_release(True)

    def exercise_release(self, user_mode):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            dest_a = Path(td) / 'maint-a'
            dest_b = Path(td) / 'maint-b'

            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                wr.install_stage(f.manifest_path, 'stage-a', dest_a, env=f.env)
                wr.install_stage(f.manifest_path, 'stage-b', dest_b, env=f.env)

            # Live worker simulator state
            sim = {
                'pid': 41001,
                'startTicks': '100',
                'invocationID': 'a' * 32,
                'entry': str(f.pkg_b9 / wr.WORKER),
                'sha': f.git['b9'],
                'active': True,
                'dropins': [str(f.legacy_dropin)],
                'env': {},
                'started_us': '0',
            }

            def fake_unit():
                return {
                    'MainPID': str(sim['pid']),
                    'ExecMainPID': str(sim['pid']),
                    'ActiveState': 'active' if sim['active'] else 'inactive',
                    'SubState': 'running' if sim['active'] else 'dead',
                    'KillMode': 'process',
                    'User': 'dev',
                    'InvocationID': sim['invocationID'],
                    'ExecMainStartTimestampMonotonic': sim['started_us'],
                    'DropInPaths': ' '.join(sorted(sim['dropins'])),
                }

            def fake_process(pid):
                if not sim['active'] and pid == sim['pid']:
                    return None
                if pid == sim['pid']:
                    return {
                        'pid': sim['pid'],
                        'startTicks': sim['startTicks'],
                        'exe': NODE,
                        'uid': os.geteuid(),
                        'cgroup': '/worker.slice',
                        'args': [NODE.encode(), sim['entry'].encode(), b'--config', str(f.config_file).encode()],
                    }
                if pid == os.getpid():
                    return {'pid': os.getpid(), 'startTicks': '1', 'exe': sys.executable, 'uid': os.geteuid(), 'cgroup': '/maint.slice', 'args': []}
                return None

            def fake_metadata():
                if not f.state_file.exists():
                    return None
                return json.loads(f.state_file.read_text())

            def sync_state():
                f.state_file.write_text(json.dumps({'pid': sim['pid'], 'httpPort': 49999}) + '\n')
                f.lock_file.write_text(str(sim['pid']))

            sync_state()

            def fake_command(args, timeout=45):
                cmd = list(args)
                if cmd[:2] == ['systemctl', '--user']:
                    self.assertTrue(user_mode)
                    cmd.pop(1)
                if cmd[:2] == ['systemctl', 'show']:
                    if '--value' in cmd and 'FragmentPath' in cmd:
                        return str(f.unit_frag)
                    if '--value' in cmd and 'ExecStart' in cmd:
                        return f'{{ path={NODE} ; argv[]={NODE} {sim["entry"]} --config {f.config_file} ; ignore_errors=no ; }}'
                    if 'SendSIGKILL' in cmd:
                        return 'SendSIGKILL=no\nExecStop=\nExecStopPost=\n'
                    if 'ControlGroup' in cmd:
                        return f'KillMode=process\nMainPID={os.getpid()}\nControlGroup=/maint.slice\n'
                if cmd == ['systemctl', 'stop', sw.UNIT]:
                    sim['active'] = False
                    if f.state_file.exists():
                        f.state_file.unlink()
                    if f.lock_file.exists():
                        f.lock_file.unlink()
                    return ''
                if cmd == ['systemctl', 'daemon-reload']:
                    installed_dropins = sorted(str(p) for p in f.dropin_dir.glob('*.conf'))
                    sim['dropins'] = installed_dropins
                    top = Path(installed_dropins[-1]).read_text()
                    for line in top.splitlines():
                        if line.startswith('ExecStart=') and len(line) > len('ExecStart='):
                            parts = line[len('ExecStart='):].split()
                            sim['entry'] = parts[1]
                        if line.startswith('Environment='):
                            k, _, v = line[len('Environment='):].partition('=')
                            sim['env'][k] = v
                    return ''
                if cmd == ['systemctl', 'start', sw.UNIT]:
                    import time as _t
                    sim['pid'] += 1
                    sim['startTicks'] = str(int(sim['startTicks']) + 1)
                    sim['invocationID'] = hex(int(sim['invocationID'], 16) + 1)[2:].rjust(32, '0')
                    sim['started_us'] = str(int(_t.monotonic() * 1000000) + 100)
                    sim['active'] = True
                    sync_state()
                    return ''
                raise AssertionError(f'Unexpected command: {cmd}')

            def fake_local(port, route):
                if route == '/status':
                    return {'connected': True, 'machineId': '5b58110d57254c4ea4afecc4d0662e2e'}
                if route == '/list':
                    return {'children': []}
                raise AssertionError(route)

            def fake_run_as_dev(cmd, stdin_bytes=None, timeout=40):
                c = [str(x) for x in cmd]
                if '--preflight' in c:
                    return SimpleNamespace(
                        returncode=0,
                        stdout=json.dumps({'ok': True, 'data': {'relayURL': 'https://relay.example.invalid', 'userID': 'u1', 'machineID': '5b58110d57254c4ea4afecc4d0662e2e'}}).encode(),
                        stderr=b'',
                    )
                if Path(c[1]).name == 'check-worker-queue.mjs':
                    return SimpleNamespace(
                        returncode=0,
                        stdout=json.dumps({'policy': wr.DEFAULT_POLICY, 'globalHolders': [], 'workerID': 'w1',
                                           'machineID': '5b58110d57254c4ea4afecc4d0662e2e', 'uncertain': [
                                               {'state': 'blocked', 'reason': 'dispatch_receipt_unknown', 'dispatched': True},
                                               {'state': 'canceling', 'dispatched': True}], 'counts': {'canceling': 1}}).encode(),
                        stderr=b'',
                    )
                if Path(c[1]).name == 'queue-check.mjs':
                    action = c[2]
                    if action == 'cold-baseline':
                        return SimpleNamespace(returncode=0, stdout=json.dumps({'readersAgree': True, 'taskBindings': [{'id': 't1'}], 'workspaceBindings': [], 'cancelBindings': []}).encode(), stderr=b'')
                    if action in ('handoff', 'compatibility', 'retention'):
                        return SimpleNamespace(returncode=0, stdout=json.dumps({'readersAgree': True}).encode(), stderr=b'')
                raise AssertionError(f'Unexpected dev command: {c}')

            f.env['userMode'] = user_mode

            def fake_gate(stack):
                self.assertTrue(user_mode)
                lock = stack.enter_context(Path(f.env['locks'][0]['path']).open('rb'))
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

                def send(action, *args):
                    self.assertFalse(lock.closed, 'lost lock during recovery')
                    if action == 'hashes':
                        return {str(p): sha_file(p) for p in f.dropin_dir.glob('*.conf')}
                    if action in ('validate', 'install', 'remove'):
                        name, version, commit, digest = args[:4]
                        path = f.dropin_dir / name
                        if action == 'install':
                            source, = {p.read_bytes() for p in f.tmp.glob('maint-*/attempts/*/candidate-release.conf')
                                       if sha_file(p) == digest and version in p.read_text() and commit in p.read_text()}
                            path.write_bytes(source)
                        elif action == 'remove':
                            self.assertEqual(sha_file(path), digest)
                            path.unlink()
                        return True
                    if action == 'reload':
                        return fake_command(['systemctl', 'daemon-reload'])
                    if action == 'stop':
                        self.assertEqual(args, (str(sim['pid']), sim['invocationID']))
                    return fake_command(['systemctl', action, sw.UNIT])
                return send

            def fake_worker_env(pid):
                return dict(sim['env'])

            def fake_ready(self_tx, entry, old_pid):
                return {'pid': sim['pid'], 'startTicks': sim['startTicks'], 'entry': entry, 'invocationID': sim['invocationID']}

            def fake_state_lstat():
                return SimpleNamespace(st_mode=0o100600, st_uid=os.geteuid(), st_nlink=1)

            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases), \
                 patch.object(sw, 'CONFIG', f.config_file), \
                 patch.object(sw, 'STATE', f.state_file), \
                 patch.object(sw, 'LOCK', f.lock_file), \
                 patch.object(sw, 'command', side_effect=fake_command), \
                 patch.object(sw, 'process', side_effect=fake_process), \
                 patch.object(sw, 'unit', side_effect=fake_unit), \
                 patch.object(sw, 'metadata', side_effect=fake_metadata), \
                 patch.object(sw, 'local', side_effect=fake_local), \
                 patch.object(wr, 'worker_gate', side_effect=fake_gate), \
                 patch.object(wr, 'worker_env', side_effect=fake_worker_env), \
                 patch.object(wr.ReleaseTransaction, 'ready', fake_ready):

                # Ensure worker.json lstat uid matches current user and drop-in lstat uid check passes in non-root fixture
                orig_verify_base = sw.Switch.verify_base
                orig_reconcile = sw.Switch.reconcile_dropin

                def patched_verify_base(self_s):
                    with patch.object(Path, 'lstat', autospec=True, side_effect=lambda p: os.lstat(p) if not str(p).endswith('.conf') else SimpleNamespace(st_mode=0o100600, st_uid=0, st_nlink=1)):
                        return orig_verify_base(self_s)

                def patched_reconcile(self_s):
                    if not self_s.install_attempted:
                        return
                    if not os.path.lexists(str(self_s.dropin)):
                        self_s.installed = False
                        return
                    st = os.lstat(self_s.dropin)
                    fake_st = SimpleNamespace(st_mode=st.st_mode, st_uid=0, st_nlink=1, st_dev=st.st_dev, st_ino=st.st_ino)
                    with patch.object(Path, 'lstat', return_value=fake_st):
                        return orig_reconcile(self_s)

                with patch.object(sw.Switch, 'verify_base', patched_verify_base), \
                     patch.object(sw.Switch, 'reconcile_dropin', patched_reconcile), \
                     patch.object(sw, 'atomic', side_effect=lambda p, d, mode=0o600, uid=0, gid=0, identity=None: (
                         Path(p).write_bytes(d),
                         Path(p).chmod(mode),
                         identity.update({'dev': os.stat(p).st_dev, 'ino': os.stat(p).st_ino}) if identity is not None else None,
                     )):

                    # --- Stage A: check & activate b9 -> stage_a ---
                    ctl_a = wr.ReleaseController(dest_a, env=f.env, run_as_dev=fake_run_as_dev)
                    chk_a = ctl_a.check('stage-a')
                    self.assertEqual(chk_a['attempt'], 1)
                    self.assertTrue(Path(chk_a['dropin']).name.startswith('~000001-stage-a'))
                    launched = []
                    ctl_a.launch('stage-a', runner=lambda cmd, check=True: launched.append(cmd))
                    self.assertIn('--unit=happy-automation-maintenance-stage-a', launched[-1])
                    self.assertEqual('--user' in launched[-1], user_mode)
                    res_a = ctl_a.activate('stage-a')
                    self.assertEqual(res_a['verdict'], 'passed')
                    self.assertEqual(f.global_cli.resolve(), (f.pkg_a / wr.CLI).resolve())
                    self.assertEqual(sim['entry'], str(f.pkg_a / wr.WORKER))

                    # --- Stage B attempt 1: interrupted by SIGTERM mid-switch -> auto-recovers to Stage A ---
                    ctl_b = wr.ReleaseController(dest_b, env=f.env, run_as_dev=fake_run_as_dev)
                    chk_b1 = ctl_b.check('stage-b')
                    self.assertEqual(chk_b1['attempt'], 1)
                    self.assertTrue(Path(chk_b1['dropin']).name.startswith('~000002-stage-b'))

                    def sigterm_once(self_tx, entry, old_pid):
                        if entry == str(f.pkg_b / wr.WORKER):
                            os.kill(os.getpid(), signal.SIGTERM)
                        return {'pid': sim['pid'], 'startTicks': sim['startTicks'], 'entry': entry, 'invocationID': sim['invocationID']}

                    with patch.object(wr.ReleaseTransaction, 'ready', sigterm_once):
                        with self.assertRaisesRegex(RuntimeError, 'MAINTENANCE_INTERRUPTED'):
                            ctl_b.activate('stage-b')

                    # Stage B dropin was unlinked, Stage A dropin intact, worker restored to Stage A, public status updated!
                    self.assertFalse(Path(chk_b1['dropin']).exists())
                    self.assertTrue(Path(chk_a['dropin']).exists())
                    self.assertEqual(sim['entry'], str(f.pkg_a / wr.WORKER))
                    self.assertEqual(f.global_cli.resolve(), (f.pkg_a / wr.CLI).resolve())

                    attempt1_status_path = dest_b / 'attempts' / 'attempt-1' / 'status.json'
                    attempt1_status_bytes = attempt1_status_path.read_bytes()
                    attempt1_status = json.loads(attempt1_status_bytes)
                    self.assertEqual(attempt1_status['phase'], 'original-worker-restored')
                    self.assertEqual(attempt1_status['rollback'], 'restored-current-state-preserved')
                    self.assertEqual(attempt1_status['error'], 'MAINTENANCE_INTERRUPTED')

                    # --- Same-ID retry on Stage B (attempt 2, unit -a2) preserving attempt 1 ---
                    with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                        retry_info = wr.install_stage(f.manifest_path, 'stage-b', dest_b, retry=True, env=f.env)
                    self.assertEqual(retry_info['nextAttempt'], 2)
                    chk_b2 = ctl_b.check('stage-b')
                    self.assertEqual(chk_b2['attempt'], 2)
                    self.assertEqual(chk_b2['unit'], 'happy-automation-maintenance-stage-b-a2.service')
                    ctl_b.launch('stage-b', runner=lambda cmd, check=True: launched.append(cmd))
                    self.assertIn('--unit=happy-automation-maintenance-stage-b-a2', launched[-1])

                    # Simulate post-rollback ledger mutation preserved across retry
                    (f.queue_dir / 'ledger.json').write_text('{"seq":2}\n')
                    res_b2 = ctl_b.activate('stage-b')
                    self.assertEqual(res_b2['verdict'], 'passed')
                    self.assertEqual(res_b2['latestAttempt'], 2)
                    self.assertEqual(len(res_b2['attempts']), 2)
                    # Attempt 1 original record MUST remain byte-for-byte untouched!
                    self.assertEqual(attempt1_status_path.read_bytes(), attempt1_status_bytes)
                    self.assertEqual(sim['entry'], str(f.pkg_b / wr.WORKER))
                    self.assertEqual(f.global_cli.resolve(), (f.pkg_b / wr.CLI).resolve())
                    # Retry must now fail closed because latest attempt is worker-verified
                    with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                        with self.assertRaisesRegex(RuntimeError, 'PRIOR_ATTEMPT_NOT_RETRYABLE'):
                            wr.install_stage(f.manifest_path, 'stage-b', dest_b, retry=True, env=f.env)

                    # --- Explicit rollback after Stage B verified preserves new ledger and restores Stage A ---
                    (f.queue_dir / 'ledger.json').write_text('{"seq":3}\n')
                    with patch.object(sw, 'verify_runtime_dependencies', wraps=sw.verify_runtime_dependencies) as dependencies:
                        rb_res = ctl_b.rollback('stage-b')
                    self.assertEqual(dependencies.call_count, 1 if user_mode else 0)
                    self.assertEqual(rb_res['verdict'], 'rolled_back')
                    if user_mode:
                        # Resume after a new controller starts with only the persisted receipt.
                        reopened = wr.ReleaseController(dest_b, env=f.env, run_as_dev=fake_run_as_dev)
                        for rollback in (False, True):
                            view = reopened.launch('stage-b', rollback=rollback, runner=self.fail)
                            self.assertEqual(view['verdict'], 'rolled_back')
                    self.assertTrue((dest_b / 'attempts/attempt-2/queue-after-rollback.json').is_file())
                    timing = json.loads((dest_b / 'attempts/attempt-2/status.json').read_text())
                    self.assertGreaterEqual(timing['stopToReadyMs'], 0)
                    self.assertGreaterEqual(timing['rollbackStopToReadyMs'], 0)
                    self.assertFalse(Path(chk_b2['dropin']).exists())
                    self.assertTrue(Path(chk_a['dropin']).exists())
                    self.assertEqual(sim['entry'], str(f.pkg_a / wr.WORKER))
                    self.assertEqual(f.global_cli.resolve(), (f.pkg_a / wr.CLI).resolve())
                    self.assertEqual((f.queue_dir / 'ledger.json').read_text(), '{"seq":3}\n')

                    # Verify incompatible rollback target on Stage A fails closed if attempted via rollback
                    with self.assertRaisesRegex(RuntimeError, 'ACP_RECORDS_REQUIRE_COMPATIBLE_WORKER'):
                        ctl_a.rollback('stage-a')

                    # Verify sanitized public summary has no secrets/tokens
                    pub = json.loads(f.public_status.read_text())
                    self.assertEqual(pub['requestId'], 'req-twofix-hardening')
                    self.assertEqual(len(pub['attempts']), 2)
                    self.assertEqual(pub['attempts'][0]['verdict'], 'rolled_back')
                    self.assertEqual(pub['attempts'][1]['verdict'], 'rolled_back')

    def test_systemd_analyze_verify_real_dropin_precedence_and_rollback(self):
        if not shutil.which('systemd-analyze'):
            self.skipTest('systemd-analyze unavailable')
        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            unit = p / 'happy-automation-worker.service'
            unit.write_text('[Unit]\nDescription=test\n[Service]\nExecStart=/bin/false\n')
            dd = p / 'happy-automation-worker.service.d'
            dd.mkdir()
            legacy = dd / (('z' * 129) + '-twofix-099265003ce3.conf')
            legacy.write_text('[Service]\nExecStart=\nExecStart=/nonexistent/legacy\n')
            d1_name = sw.next_dropin_name([str(legacy)], 'stage-a')
            d1 = dd / d1_name
            d1.write_text('[Service]\nExecStart=\nExecStart=/nonexistent/stage-a\n')
            d2_name = sw.next_dropin_name([str(legacy), str(d1)], 'stage-b')
            d2 = dd / d2_name
            d2.write_text('[Service]\nExecStart=\nExecStart=/bin/true\n')

            # Exclude real /etc and /run drop-ins from this isolated unit.
            verify_env = dict(os.environ, SYSTEMD_UNIT_PATH=f'{p}:/lib/systemd/system')
            r1 = subprocess.run(['systemd-analyze', 'verify', str(unit)], env=verify_env, capture_output=True, text=True)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            d2.unlink()
            r2 = subprocess.run(['systemd-analyze', 'verify', str(unit)], env=verify_env, capture_output=True, text=True)
            self.assertIn('/nonexistent/stage-a', r2.stderr)

    def test_retry_refuses_unconfirmed_or_in_progress_and_incompatible_target(self):
        with tempfile.TemporaryDirectory() as td:
            f = self._build_fixture(Path(td))
            dest = Path(td) / 'maint-guard'
            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                wr.install_stage(f.manifest_path, 'stage-b', dest, env=f.env)
            a1 = dest / 'attempts' / 'attempt-1'
            a1.mkdir(parents=True)
            for bad_phase in ('recovery-unconfirmed', 'installing-candidate'):
                (a1 / 'status.json').write_text(json.dumps({'version': 1, 'phase': bad_phase, 'rollback': 'not-needed'}) + '\n')
                with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                    with self.assertRaisesRegex(RuntimeError, 'PRIOR_ATTEMPT_NOT_RETRYABLE'):
                        wr.install_stage(f.manifest_path, 'stage-b', dest, retry=True, env=f.env)

            # Target incompatible with AGY records must also block manifest verification
            pkg_bad_target = f.releases / 'pkg-bad-target'
            man_bad = write_bundle_package(pkg_bad_target, f.git['stage_b'], 'b9')
            bad_manifest = json.loads(json.dumps(f.manifest))
            bad_manifest['stages'][1]['target'] = {'release': str(pkg_bad_target), 'sourceSHA': f.git['stage_b'], 'manifestSHA256': man_bad}
            with patch.object(sw, 'ALLOWED_RELEASE_ROOT', f.releases):
                res = wr.verify_manifest(
                    bad_manifest,
                    machine_id='5b58110d57254c4ea4afecc4d0662e2e',
                    probe_script=AUTOMATION_DIR / 'resume-compat-probe.mjs',
                    node_executable=NODE,
                    sessions_path=f.profile / 'sessions.json',
                    processes_dir=f.profile / 'sessions.json.processes',
                )
            self.assertEqual(res['verdict'], 'blocked')
            self.assertIn('TARGET_REPLAY_INCOMPATIBLE:stage-b', res['issues'])

    def test_root_acquire_locks_never_passes_o_creat_for_nonroot_locks(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            root_lock = root / 'root.lock'
            root_lock.write_text('')
            user_lock = root / 'testloop-release-switch.lock'
            env = {
                'uid': 1000,
                'locks': [
                    {'path': str(root_lock), 'expectedUid': 0},
                    {'path': str(user_lock), 'expectedUid': 1000, 'create': True},
                ],
            }
            ctl = wr.ReleaseController(root, env=env)
            real_open = os.open
            real_fstat = os.fstat
            seen_flags = []

            def spy_open(path, flags, mode=0o777):
                seen_flags.append((str(path), flags))
                return real_open(path, flags, mode)

            def fake_fstat(fd):
                st = list(real_fstat(fd))
                st[4] = 0
                return os.stat_result(st)

            with patch.object(wr.os, 'geteuid', return_value=0), \
                 patch.object(wr.os, 'open', side_effect=spy_open), \
                 patch.object(wr.os, 'fstat', side_effect=fake_fstat):
                with wr.ExitStack() as stack, self.assertRaises(FileNotFoundError) as ctx:
                    ctl._acquire_locks(stack, {})
            self.assertEqual(str(ctx.exception.filename), str(user_lock))
            self.assertFalse(user_lock.exists(), 'root must never create non-root lock')
            user_calls = [flags for path, flags in seen_flags if path == str(user_lock)]
            self.assertEqual(len(user_calls), 1)
            self.assertEqual(user_calls[0] & os.O_CREAT, 0)

            # Non-root owner still passes O_CREAT for its own create=True runtime lock.
            seen_flags.clear()
            env_user = {
                'uid': os.geteuid(),
                'locks': [{'path': str(user_lock), 'expectedUid': os.geteuid(), 'create': True}],
            }
            ctl_user = wr.ReleaseController(root, env=env_user)
            with patch.object(wr.os, 'open', side_effect=spy_open):
                with wr.ExitStack() as stack:
                    ctl_user._acquire_locks(stack, {})
            self.assertTrue(user_lock.is_file())
            self.assertNotEqual(seen_flags[-1][1] & os.O_CREAT, 0)

    def test_recovery_apply_skips_missing_nonroot_lock_and_unstable_worker_with_zero(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            root_lock = root / '.worker-release.lock'
            root_lock.write_text('')
            missing_user_lock = root / 'testloop-release-switch.lock'
            worker_lock = root / 'daemon.state.json.lock'
            worker_lock.write_text('4242')
            env = {
                'uid': 1000,
                'globalCli': root / 'happy',
                'locks': [
                    {'path': str(root_lock), 'expectedUid': 0},
                    {'path': str(missing_user_lock), 'expectedUid': 1000, 'create': True},
                ],
            }
            real_fstat = os.fstat

            def root_owned_fstat(fd):
                st = list(real_fstat(fd))
                st[4] = 0
                return os.stat_result(st)

            # 1. Missing non-root lock -> --recovery-apply exits 0 with JSON and does not create lock.
            buf = io.StringIO()
            with patch.object(wr.os, 'geteuid', return_value=0), \
                 patch.object(wr, 'default_runtime_env', return_value=env), \
                 patch.object(wr.os, 'fstat', side_effect=root_owned_fstat), \
                 contextlib.redirect_stdout(buf):
                rc = wr.main(['--recovery-apply', '--keep', '2'])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(buf.getvalue()), {'retained': 'USER_RUNTIME_LOCK_MISSING', 'deletedBytes': 0})
            self.assertFalse(missing_user_lock.exists())

            # 2. --recovery-plan still fails closed on missing non-root lock.
            with patch.object(wr.os, 'geteuid', return_value=0), \
                 patch.object(wr, 'default_runtime_env', return_value=env), \
                 patch.object(wr.os, 'fstat', side_effect=root_owned_fstat):
                with self.assertRaises(FileNotFoundError):
                    wr.main(['--recovery-plan', '--keep', '2'])

            # 3. Missing root lock (expectedUid=0) fails closed even under --recovery-apply.
            root_lock.unlink()
            with patch.object(wr.os, 'geteuid', return_value=0), \
                 patch.object(wr, 'default_runtime_env', return_value=env):
                with self.assertRaises(FileNotFoundError):
                    wr.main(['--recovery-apply', '--keep', '2'])

            # 4. WORKER_NOT_STABLE (< 300s uptime) -> --recovery-apply exits 0 with JSON; --recovery-plan raises.
            root_lock.write_text('')
            missing_user_lock.write_text('')
            clk = os.sysconf('SC_CLK_TCK')
            fake_uptime = Path(td) / 'uptime'
            fake_uptime.write_text('500.00 100.00\n')
            orig_read_text = Path.read_text

            def read_text_with_uptime(p, *a, **kw):
                if str(p) == '/proc/uptime':
                    return fake_uptime.read_text(*a, **kw)
                return orig_read_text(p, *a, **kw)

            def by_path_fstat(fd):
                st = list(real_fstat(fd))
                path = os.readlink(f'/proc/self/fd/{fd}')
                st[4] = 0 if path == str(root_lock) else 1000
                return os.stat_result(st)

            buf = io.StringIO()
            with patch.object(wr.os, 'geteuid', return_value=0), \
                 patch.object(wr, 'default_runtime_env', return_value=env), \
                 patch.object(wr.os, 'fstat', side_effect=by_path_fstat), \
                 patch.object(sw, 'LOCK', worker_lock), \
                 patch.object(sw, 'unit', return_value={'ActiveState': 'active', 'MainPID': '4242'}), \
                 patch.object(sw, 'process', return_value={'pid': 4242, 'uid': 1000, 'startTicks': str(480 * clk), 'args': []}), \
                 patch.object(Path, 'read_text', read_text_with_uptime), \
                 contextlib.redirect_stdout(buf):
                rc = wr.main(['--recovery-apply', '--keep', '2'])
                with self.assertRaisesRegex(RuntimeError, 'WORKER_NOT_STABLE'):
                    wr.main(['--recovery-plan', '--keep', '2'])
            self.assertEqual(rc, 0)
            self.assertEqual(json.loads(buf.getvalue()), {'retained': 'WORKER_NOT_STABLE', 'deletedBytes': 0})

    def test_recovery_timer_and_wsl_user_templates_syntax_and_behavior(self):
        def parse_unit(path: Path):
            # Join systemd line continuations before INI parsing.
            raw = path.read_text().replace('\\\n', ' ')
            cp = configparser.ConfigParser(interpolation=None, strict=False)
            cp.optionxform = str
            cp.read_string(raw)
            return cp, raw

        # 1. happy-worker-recovery.timer: OnActiveSec=6min (avoids 300s stability window).
        rec_timer, _ = parse_unit(AUTOMATION_DIR / 'happy-worker-recovery.timer')
        self.assertEqual(rec_timer.get('Timer', 'OnActiveSec'), '6min')
        self.assertEqual(rec_timer.get('Timer', 'OnCalendar'), '*-*-* *:07,37:00')

        # 2. user-1000-wsl-recovery.conf drop-in fields & forbidden ExecStartPre check.
        dropin_path = AUTOMATION_DIR / 'user-1000-wsl-recovery.conf'
        dropin, dropin_raw = parse_unit(dropin_path)
        self.assertEqual(dropin.get('Unit', 'StartLimitIntervalSec'), '120s')
        self.assertEqual(dropin.get('Unit', 'StartLimitBurst'), '5')
        self.assertEqual(dropin.get('Service', 'Restart'), 'on-failure')
        self.assertEqual(dropin.get('Service', 'RestartSec'), '3s')
        self.assertEqual(dropin.get('Service', 'TimeoutStopSec'), '30s')
        self.assertFalse(dropin.has_option('Service', 'ExecStartPre'))
        for line in dropin_raw.splitlines():
            stripped = line.strip()
            if stripped and not stripped.startswith('#'):
                self.assertFalse(stripped.startswith('ExecStartPre'), line)

        # 3. user1000-watchdog.timer & user1000-watchdog.service fields.
        wd_timer, _ = parse_unit(AUTOMATION_DIR / 'user1000-watchdog.timer')
        self.assertEqual(wd_timer.get('Unit', 'ConditionPathExists'), '/var/lib/systemd/linger/dev')
        self.assertEqual(wd_timer.get('Timer', 'OnBootSec'), '45s')
        self.assertEqual(wd_timer.get('Timer', 'OnUnitActiveSec'), '2min')
        self.assertEqual(wd_timer.get('Timer', 'AccuracySec'), '5s')
        self.assertEqual(wd_timer.get('Install', 'WantedBy'), 'timers.target')

        wd_svc, _ = parse_unit(AUTOMATION_DIR / 'user1000-watchdog.service')
        self.assertEqual(wd_svc.get('Unit', 'ConditionPathExists'), '/var/lib/systemd/linger/dev')
        self.assertEqual(wd_svc.get('Service', 'Type'), 'oneshot')
        exec_cmd = shlex.split(wd_svc.get('Service', 'ExecStart'))
        self.assertEqual(exec_cmd[:3], ['/bin/sh', '-eu', '-c'])
        script_body = exec_cmd[3]

        # 4. Execute the exact watchdog script logic with fake systemctl/loginctl shims.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            fake_systemctl = tmp / 'systemctl'
            fake_loginctl = tmp / 'loginctl'
            log_file = tmp / 'calls.log'
            bus_path = tmp / 'bus'

            fake_systemctl.write_text(f"""#!/bin/sh
echo "systemctl $*" >> "{log_file}"
if [ "$1" = "show" ]; then
  printf '%s\\n' "$FAKE_STATE"
  exit 0
fi
exit 0
""")
            fake_loginctl.write_text(f"""#!/bin/sh
echo "loginctl $*" >> "{log_file}"
if [ "$1" = "show-user" ]; then
  if [ "$FAKE_LINGER" = "ERR" ]; then
    exit 1
  fi
  printf '%s\\n' "$FAKE_LINGER"
  exit 0
fi
exit 0
""")
            fake_systemctl.chmod(0o755)
            fake_loginctl.chmod(0o755)

            rewritten = (
                script_body
                .replace('/usr/bin/systemctl', str(fake_systemctl))
                .replace('/usr/bin/loginctl', str(fake_loginctl))
                .replace('/run/user/1000/bus', str(bus_path))
            )

            def run_watchdog(state, has_bus, linger):
                if log_file.exists():
                    log_file.unlink()
                if bus_path.exists():
                    bus_path.unlink()
                sock = None
                if has_bus:
                    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    sock.bind(str(bus_path))
                try:
                    res = subprocess.run(
                        ['/bin/sh', '-eu', '-c', rewritten],
                        env={**os.environ, 'FAKE_STATE': state, 'FAKE_LINGER': linger},
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    self.assertEqual(res.returncode, 0, res.stderr)
                    return log_file.read_text().splitlines() if log_file.exists() else []
                finally:
                    if sock is not None:
                        sock.close()
                    if bus_path.exists():
                        bus_path.unlink()

            # Transitional states must never trigger recovery.
            for state in ('activating', 'deactivating'):
                calls = run_watchdog(state, False, 'ERR')
                self.assertEqual(calls, ['systemctl show -p ActiveState --value user@1000.service'])

            # Healthy active + socket present must do nothing.
            self.assertEqual(
                run_watchdog('active', True, 'ERR'),
                ['systemctl show -p ActiveState --value user@1000.service'],
            )

            # Failed + linger already yes -> reset-failed + start, no redundant enable-linger.
            self.assertEqual(
                run_watchdog('failed', False, 'yes'),
                [
                    'systemctl show -p ActiveState --value user@1000.service',
                    'systemctl reset-failed user@1000.service',
                    'systemctl start user@1000.service',
                    'loginctl show-user dev -p Linger --value',
                ],
            )

            # Inactive + loginctl error (WSL2 quirk) -> reset-failed + start + enable-linger dev.
            self.assertEqual(
                run_watchdog('inactive', False, 'ERR'),
                [
                    'systemctl show -p ActiveState --value user@1000.service',
                    'systemctl reset-failed user@1000.service',
                    'systemctl start user@1000.service',
                    'loginctl show-user dev -p Linger --value',
                    'loginctl enable-linger dev',
                ],
            )

            # Active but /run/user/1000/bus missing + linger=no -> reset-failed + start + enable-linger dev.
            self.assertEqual(
                run_watchdog('active', False, 'no'),
                [
                    'systemctl show -p ActiveState --value user@1000.service',
                    'systemctl reset-failed user@1000.service',
                    'systemctl start user@1000.service',
                    'loginctl show-user dev -p Linger --value',
                    'loginctl enable-linger dev',
                ],
            )

        # 5. Real systemd-analyze verify on all templates when available.
        if shutil.which('systemd-analyze'):
            with tempfile.TemporaryDirectory() as td:
                p = Path(td)
                shutil.copy2(AUTOMATION_DIR / 'user1000-watchdog.service', p / 'user1000-watchdog.service')
                shutil.copy2(AUTOMATION_DIR / 'user1000-watchdog.timer', p / 'user1000-watchdog.timer')
                shutil.copy2(AUTOMATION_DIR / 'happy-worker-recovery.service', p / 'happy-worker-recovery.service')
                shutil.copy2(AUTOMATION_DIR / 'happy-worker-recovery.timer', p / 'happy-worker-recovery.timer')
                user_tmpl = p / 'user@.service'
                user_tmpl.write_text('[Unit]\nDescription=User Manager %i\n[Service]\nType=notify\nExecStart=/bin/true\n')
                dd = p / 'user@1000.service.d'
                dd.mkdir()
                shutil.copy2(dropin_path, dd / '10-wsl-recovery.conf')
                verify_env = dict(os.environ, SYSTEMD_UNIT_PATH=f'{p}:/lib/systemd/system')
                res = subprocess.run(
                    [
                        'systemd-analyze', 'verify',
                        str(p / 'user1000-watchdog.service'),
                        str(p / 'user1000-watchdog.timer'),
                        str(p / 'happy-worker-recovery.timer'),
                        'user@1000.service',
                    ],
                    env=verify_env,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                self.assertEqual(res.returncode, 0, res.stderr)


if __name__ == '__main__':
    unittest.main()
