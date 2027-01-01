"""All fixtures live below TemporaryDirectory. No real Docker, systemd, Expo or deployment calls."""
from contextlib import ExitStack, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import main as m
import preview as p
import publish
import retention as r
import storage as s


class Rotation(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(TemporaryDirectory())).resolve()
        self.log = stack.enter_context(redirect_stdout(StringIO()))
        state = self.root / 'state'
        for module, paths in [
            (s, dict(STATE=state, DOWNLOADS=self.root/'downloads', FIXED=self.root/'fixed',
                     LIVE=self.root/'web', TESTLOOP=self.root/'testloop', E2E=[self.root/'runs'])),
            (publish, dict(STATE=state, DOWNLOADS=self.root/'downloads')),
            (p, dict(BASE=self.root/'fixed', STATE=self.root, RUN=self.root, OVERLAYS=self.root/'units')),
        ]:
            stack.enter_context(patch.multiple(module, **paths))
        stack.enter_context(patch.object(s, 'task_refs'))
        self.idle = stack.enter_context(patch.object(s, 'idle'))
        stack.enter_context(patch.object(m, 'inspect'))  # use tiny synthetic payloads
        stack.enter_context(patch.object(m, 'source', side_effect=lambda *a, **kw: self.rev))
        stack.enter_context(patch.object(m, 'environment', return_value={}))
        stack.enter_context(patch.object(m, 'git', side_effect=lambda cmd,*a: self.rev if cmd=='rev-parse' else ''))
        stack.enter_context(patch.object(r, 'git'))
        stack.enter_context(patch.object(r, 'lock_digest', return_value=m.sha(m.ROOT / 'pnpm-lock.yaml')))
        self.rev = '0'*40

    def make(self, i, target='windows'):
        self.rev = str(i)*40
        rid = 'sample-' + str(i)
        out = r.directory(target, rid)
        a = SimpleNamespace(target=target, request=rid, out=out, action='publish', confirm=target,
                            baseline=str(i-1)*40, evidence=out/'proof.json', apply=None)
        tree = out / 'artifact'
        tree.mkdir(parents=True, mode=0o700)
        out.chmod(0o700)
        (tree / 'file').write_text(self.rev)
        if target == '8989':
            (tree/'source-sha').write_text(self.rev + '\n')
            (tree/'fixed-entry.sha256').write_text(m.sha(tree/'file')+'  file\n')
        (out / 'source-sha').write_text(self.rev)
        m.write(out / 'manifest.json', m.inventory(tree))
        meta = dict(target=target, sourceSHA=self.rev, testloop=self.rev, lock=m.sha(m.ROOT / 'pnpm-lock.yaml'),
                    artifactIdentity=s.identity(tree), manifestSHA256=m.sha(out/'manifest.json'))
        m.write(out / 'release.json', meta)
        a.seal = m.sha(out/'release.json')
        m.write(a.evidence, dict(target=target, request=rid, seal=a.seal, status='passed',
                                  sourceSHA=self.rev, rollbackVerified=True, checks=['sample']))
        return a

    def release(self, i, target='windows', accept=True):
        a = self.make(i, target)
        m.run(a)
        if accept:
            a.action = 'accept'
            m.run(a)
            self.assertFalse((a.out/'artifact').exists(), self.log.getvalue())
        return a

    def test_versions_and_real_handoffs(self):
        other = self.make(1, 'ios')
        first, second, third, fourth, fifth = [self.release(i) for i in range(1,6)]
        base = s.DOWNLOADS / 'windows'
        for retired in (first, second):
            self.assertFalse((base / retired.request / 'artifact').exists())
            self.assertTrue((base / retired.request / 'handoff.json').exists())
        self.assertTrue((other.out/'artifact/file').exists())
        m.run(fifth)  # repeat acceptance
        self.assertEqual(r.collect(fifth, True), 0)
        for a, expected in [(fifth, fourth), (fourth, third)]:
            a.action = 'rollback'
            self.rev = (a.out/'source-sha').read_text()
            m.run(a)
            self.assertEqual((base/'current').resolve(), base/expected.request)
            self.assertEqual((base/'current/artifact/file').read_text(), (expected.out/'source-sha').read_text())

    def test_live_process_must_match_unit(self):
        dest = s.FIXED / ('a'*40)
        state = dict(ActiveState='active', WorkingDirectory=str(dest/'packages/happy-app'),
                     DropInPaths='current.conf', ExecStart=str(dest/'launch-8989.py'), MainPID=str(os.getpid()))
        with self.assertRaisesRegex(ValueError, '活进程'):
            r._verify_8989_live(dest, {'drop':'current.conf'}, state)

    def test_unaccepted_rotation_real_publish_and_rollback(self):
        root = s.DOWNLOADS / 'windows'
        now = time.time() + 90000
        sizes = []
        for n in range(1, 8):
            a = self.release(n, accept=False)
            lock = s.STATE / 'windows/release.lock'
            lock.touch()
            real = s.output
            with patch.object(s, 'output', side_effect=lambda *args, **kw: '' if args[0] == 'docker' else real(*args, **kw)):
                with s.locked([lock]):
                    self.assertEqual(r.maintain(True, now)['reclaimedBytes'], 0)
                plan = r.maintain(False, now)
                self.assertTrue((a.out/'artifact').exists())
                first = r.maintain(True, now)
                self.assertEqual(plan['estimatedReclaimableBytes'], first['reclaimedBytes'])
                self.assertEqual(r.maintain(True, now)['reclaimedBytes'], 0)
                self.assertFalse((a.out/'accepted.json').exists())
                self.assertFalse((a.out/'artifact').exists(), str(first))
                self.assertEqual((root/'current/artifact/file').read_text(), self.rev)
                dirs = list(root.glob('sample-*/artifact'))
                self.assertEqual(len(dirs), min(n, 3))
                sizes.append(sum(s.du(dirs).values()))
        self.assertEqual(len(set(sizes[2:])), 1)
        a.action = 'rollback'
        m.run(a)
        self.assertEqual((root/'current/artifact/file').read_text(), '6'*40)

    def test_web_quick_order_and_legacy_retired_copy(self):
        a = self.make(1, 'web')
        artifact, manifest, meta = a.out/'artifact', a.out/'manifest.json', a.out/'release.json'
        (artifact/'Z').write_text('asset')
        manifest.write_text(json.dumps(list(reversed(m.inventory(artifact)))))
        meta.write_text(json.dumps(dict(s.read(meta), manifestSHA256=m.sha(manifest))))
        s.record_build_status(a.out, state='built', target='web', request=a.request,
                              finishedAt=time.time(), sourceSHA=self.rev, seal=m.sha(meta))
        later = time.time() + 90000
        self.assertIn(artifact, s.failed_builds(['web'], now=later)[0])
        (artifact/'Z').write_text('other')
        self.assertFalse(s.failed_builds(['web'], now=later)[0])
        (artifact/'Z').write_text('asset')
        root = s.TESTLOOP/a.request
        root.mkdir(parents=True, mode=0o700)
        receipt = root/'receipt.json'
        target = dict(indexSHA256='a'*64, sourceSHA=self.rev)
        m.write(receipt, dict(component='web', requestId=a.request, direction='forward', storageVersion=1,
                status='deployed_pending_acceptance', artifact=str(root/'web-artifact'), target=target,
                readback=target, pins=dict(manifestSHA256=m.sha(manifest))))
        m.write(root/'web-stage-result.json', dict(id=a.request, state='released', sourceSHA=self.rev,
                                                receiptSHA256=m.sha(receipt)))
        plan = lambda: r.redundant('web', later, [])
        self.assertFalse(plan())
        self.assertFalse(s.failed_builds(['web'], now=later)[0])
        marker = root/'retired.json'
        m.write(marker, dict(state='retired', scope='web', id=a.request, hash=m.sha(receipt),
                             paths=[str(root/'web-artifact/artifact')]))
        self.assertFalse(r.redundant('web', time.time(), []))
        self.assertIn(artifact, plan())
        (root/'.keep').touch()
        self.assertFalse(plan())
        (root/'.keep').unlink()
        with receipt.open('a') as f:
            f.write(' ')
        self.assertFalse(plan())
        self.assertTrue(artifact.exists())

    def test_unpublished_web_after_interrupted_stage(self):
        a = self.make(1, 'web')
        s.record_build_status(a.out, state='built', target='web', request=a.request,
                              finishedAt=time.time(), sourceSHA=self.rev, seal=a.seal)
        request = s.TESTLOOP/a.request
        request.mkdir(parents=True, mode=0o700)
        stage = request/'web-artifact'
        stage.mkdir(mode=0o700)
        m.write(request/'web-stage.json', dict(id=a.request))
        (stage/'artifact').mkdir()
        later = time.time() + 90000
        self.assertFalse(s.failed_builds(['web'],now=later)[0])
        (stage/'artifact').rmdir()
        self.assertFalse(s.failed_builds(['web'])[0])
        self.assertIn(a.out/'artifact',s.failed_builds(['web'],now=later)[0])
        (request/'request.lock').touch()
        self.assertFalse(s.failed_builds(['web'],now=later)[0])

    def test_no_accept_or_changed_pins(self):
        a = self.release(1, accept=False)
        with self.assertRaises(FileNotFoundError):
            r.collect(a, True)
        a.action = 'accept'
        a.evidence.write_text('{"status":"failed"}')
        with self.assertRaises(ValueError):
            m.run(a)
        self.assertTrue((a.out/'artifact').exists())
        b = self.release(2)
        c = self.release(3)
        d = self.release(4, accept=False)
        (b.out/'release.json').write_text('{}')
        d.action = 'accept'
        m.run(d)
        self.assertIn('回收未完成', d.reason)
        self.assertTrue((s.DOWNLOADS/'windows'/a.request).exists())
        self.assertTrue((d.out/'artifact').exists())
        self.assertTrue((c.out/'accepted.json').exists())

    def test_lock_and_reference(self):
        a = self.release(1, accept=False)
        a.action = 'accept'
        lock = s.DOWNLOADS/'windows/.lock'
        with s.locked([lock]), self.assertRaises(BlockingIOError):
            m.run(a)
        self.assertFalse((a.out/'accepted.json').exists())
        r.confirm(a)
        with s.locked([lock]), self.assertRaises(BlockingIOError):
            r.collect(a, True)
        self.assertTrue((a.out/'artifact').exists())
        self.idle.side_effect = [None, ValueError('active reference')]
        with self.assertRaisesRegex(ValueError, 'active reference'):
            r.collect(a, True)
        self.assertTrue((a.out/'artifact').exists())
        (a.out/'.keep').touch()
        with self.assertRaisesRegex(ValueError, '标记保留'):
            r.collect(a, True)

    def test_8989_promote_restore_and_interrupted_retry(self):
        s.FIXED.mkdir()
        a = self.make(1, '8989')
        artifact = a.out/'artifact'
        owner = s.identity(artifact)
        fixed = s.FIXED/self.rev
        receipt = r.receipt('8989', a.request)
        with patch.object(p, 'probe', side_effect=RuntimeError('failed probe')):
            with self.assertRaisesRegex(RuntimeError, 'failed probe'):
                m.run(a)
        self.assertEqual(s.identity(artifact), owner)
        with patch.object(p, 'probe'), patch.object(p, '_activate', side_effect=BlockingIOError):
            with self.assertRaises(BlockingIOError):
                m.run(a)
        self.assertFalse(fixed.exists())
        artifact.rename(fixed)  # SIGKILL before writing the switch intent
        a.action = 'check'
        m.run(a)
        pending = receipt.with_suffix('.pending')
        pending.touch()
        with self.assertRaisesRegex(ValueError, 'requires review'):
            m.run(a)
        pending.unlink()
        a.action = 'publish'
        self.idle.side_effect = ValueError('in use')
        with self.assertRaisesRegex(ValueError, 'in use'):
            m.run(a)
        self.assertEqual(s.identity(fixed), owner)
        self.idle.side_effect = None
        with patch.object(p, 'probe'), patch.object(p, '_activate', side_effect=lambda *args: m.write(receipt, {})):
            m.run(a)
        self.assertEqual(s.identity(fixed), owner)
        self.assertFalse(artifact.exists())

    def test_8989_only_exact_retired_copies_and_expired_asides(self):
        a = self.make(1, '8989')
        rid = 'quick-8989-' + self.rev[:12]
        out = a.out.rename(r.directory('8989', rid))
        artifact = out/'artifact'
        backup = shutil.copytree(artifact, out.parent/'staged')
        backup.chmod(0o700)
        backup = backup.rename(out.parent/(rid + '.unpublished-' + str(backup.stat().st_ino)))
        receipt = r.receipt('8989', rid)
        m.write(receipt, dict(seal=a.seal, drop=str(self.root/'retired.conf')))
        m.write(out/'published.json', dict(target='8989', request=rid, receipt=m.sha(receipt),
                 installed=[1, 2], sourceSHA=self.rev, seal=a.seal))
        now = time.time()
        later = now + s.DAY + 60
        with patch.object(s, '_is_8989_live_dev', return_value=False), patch.object(s, '_live_8989_commit', return_value='2'*40):
            self.assertFalse(r.redundant('8989', now, []))
            proof = m.read(out/'proof.json')
            proof['request'] = rid
            m.write(out/'accepted.json', dict(published=m.sha(out/'published.json'), proof=proof))
            pending = receipt.with_suffix('.pending')
            other = pending.with_name('other.pending')
            other.touch()
            self.assertFalse(r.redundant('8989', later, []))
            other.unlink()
            self.assertEqual(set(r.redundant('8989', now, [])), {artifact})
            self.assertEqual(set(r.redundant('8989', later, [])), {artifact, backup})
            (backup/'unknown').touch()
            self.assertNotIn(backup, r.redundant('8989', later+2, []))
            (backup/'unknown').unlink()
            (out/'.keep').touch()
            self.assertFalse(r.redundant('8989', later+2, []))
            (out/'.keep').unlink()
            with patch.object(s, '_live_8989_commit', return_value=self.rev):
                self.assertFalse(r.redundant('8989', later, []))
            plan = lambda: r.redundant('8989', later+2, [])
            self.idle.side_effect = ValueError('in use')
            with self.assertRaisesRegex(ValueError, 'in use'):
                s.collect(plan, automatic=True)
            self.idle.side_effect = None
            self.assertGreater(s.collect(plan, automatic=True), 0)
            self.assertEqual(s.collect(plan, automatic=True), 0)
            self.assertTrue(receipt.exists() and (out/'accepted.json').exists())

    def test_8989_copy_plan_defers_to_active_publisher(self):
        base = s.STATE.parent/'dot-quick-releases'
        base.mkdir()
        lock = base/'publish.lock'
        lock.touch()
        with s.locked([lock]), patch.object(r, 'redundant') as plan:
            with self.assertRaises(BlockingIOError):
                r.collect_8989_copies('sample-1', None)
            plan.assert_not_called()

    def test_8989_switches(self):
        s.FIXED.mkdir()
        p.OVERLAYS.mkdir()
        for lock in [self.root/'workspace-gray-x/happy-workspace-owner-8989-release.lock',
                     self.root/'happy-web-static-publish.lock', self.root/'testloop-release-switch.lock']:
            lock.parent.mkdir(exist_ok=True)
            lock.touch()
        baseline = s.FIXED/self.rev
        baseline.mkdir()
        (baseline/'file').write_text('old')
        (baseline/'source-sha').write_text(self.rev + '\n')
        (baseline/'fixed-entry.sha256').write_text(m.sha(baseline/'file')+'  file\n')
        (p.OVERLAYS/'~000000-base.conf').write_text(p.overlay(baseline))
        # Unverified extra dir must be safely retained without blocking valid 8989 rotation.
        unverified = s.FIXED/('f'*40)
        unverified.mkdir()
        (unverified/'notes.txt').write_text('keep')
        self.pid = 0
        self.inv_suffix = ''
        def state():
            drops = sorted(p.OVERLAYS.glob('*.conf'))
            config = dict(line.split('=',1) for line in drops[-1].read_text().splitlines() if '=' in line)
            return dict(config, ActiveState='active', MainPID=str(self.pid),
                        InvocationID='id'+str(self.pid)+self.inv_suffix,
                        DropInPaths=' '.join(map(str,drops)))
        def ctl(action, *args):
            if action == 'restart':
                self.pid += 1
            return str(state())
        def live(commit):
            self.assertEqual(state()['WorkingDirectory'],str(s.FIXED/commit/'packages/happy-app'))
            return state()
        with patch.object(r, '_process_cwd', side_effect=lambda pid: Path(state()['WorkingDirectory'])), \
                patch.multiple(p, state=state, ctl=ctl, live=live, probe=lambda *a:None, idle=lambda:None,
                            wait_port=lambda x:None), patch('time.sleep'):
            # All simulated commits use a private Git ancestry check.
            real = p.subprocess.run
            def run(cmd, **kw):
                if cmd[0] != 'git':
                    return real(cmd, **kw)
            with patch.object(p.subprocess, 'run', side_effect=run):
                versions = [self.release(i,'8989',accept=False) for i in range(1,6)]
                jobs = lambda: r.versions('8989', versions[-1].request, None, True, time.time())
                self.assertIn(s.FIXED/('2'*40), jobs())
                self.assertGreater(s.collect(jobs, automatic=True), 0)
                self.assertFalse(jobs())
                for a in versions[2:]:
                    self.rev = m.read(a.out/'release.json')['sourceSHA']
                    r.confirm(a)
                self.rev = '5'*40
                r.collect(versions[4], True)
                # 8989 retains current (5) and two verified predecessors.
                self.assertTrue((s.FIXED/('5'*40)).exists())
                self.assertTrue((s.FIXED/('4'*40)).exists())
                self.assertTrue((s.FIXED/('3'*40)).exists())
                for retired_rev in ('2'*40, '1'*40, '0'*40):
                    self.assertFalse((s.FIXED/retired_rev).exists(), retired_rev)
                self.assertTrue(unverified.exists())
                # Post-reboot InvocationID change must NOT break maintenance or rollback.
                self.inv_suffix = '-post-reboot'
                self.assertEqual(r.collect(versions[4], True), 0)
                a = versions[4]
                self.rev = '5'*40
                a.action = 'rollback'
                m.run(a)
                live('4'*40)

    def test_8989_shadowed_legacy_rotation(self):
        s.FIXED.mkdir()
        p.OVERLAYS.mkdir()
        for lock in [self.root/'workspace-gray-x/happy-workspace-owner-8989-release.lock',
                     self.root/'happy-web-static-publish.lock', self.root/'testloop-release-switch.lock']:
            lock.parent.mkdir(exist_ok=True)
            lock.touch()
        pnpm_store = self.root / 'pnpm-store-file'
        pnpm_store.write_bytes(b's' * 8192)
        legacy = ['a'*40, 'b'*40, 'c'*40, 'd'*40]
        for idx, rev in enumerate(legacy, 1):
            d = s.FIXED / rev
            d.mkdir(mode=0o700)
            (d / 'file').write_text(rev)
            (d / 'source-sha').write_text(rev + '\n')
            if idx == 1:
                (d / 'shared-old.js').write_bytes(b'z' * 8192)
            elif idx == 2:
                os.link(s.FIXED / legacy[0] / 'shared-old.js', d / 'shared-old.js')
            elif idx == 3:
                (d / 'node_modules').mkdir()
                os.link(pnpm_store, d / 'node_modules/pkg.js')
            (d / 'fixed-entry.sha256').write_text(m.sha(d / 'file') + '  file\n')
            # Add realistic Metro/Expo/V8 runtime caches including @ in filename.
            (d / 'metro-8989/metro-cache/00').mkdir(parents=True)
            (d / 'metro-8989/metro-cache/00/abcdef01').write_text('cache')
            (d / 'metro-8989/metro-file-map-1234abcd-5678ef01').write_text('map')
            (d / 'metro-8989/v8-compile-cache-1000/11.3.244.8-node.29').mkdir(parents=True)
            (d / 'metro-8989/v8-compile-cache-1000/11.3.244.8-node.29/yarn@1.22.22.MAP').write_text('v8')
            (d / 'packages/happy-app/.expo').mkdir(parents=True)
            (d / 'packages/happy-app/.expo/devices.json').write_text('{}')
            (p.OVERLAYS / f'~00000{idx}-legacy.conf').write_text(p.overlay(d))
        self.pid = 0
        def state():
            drops = sorted(p.OVERLAYS.glob('*.conf'))
            config = dict(line.split('=',1) for line in drops[-1].read_text().splitlines() if '=' in line)
            return dict(config, ActiveState='active', MainPID=str(self.pid),
                        InvocationID='boot-' + str(self.pid),
                        DropInPaths=' '.join(map(str,drops)))
        def ctl(action, *args):
            if action == 'restart':
                self.pid += 1
            return str(state())
        def live(commit):
            self.assertEqual(state()['WorkingDirectory'], str(s.FIXED/commit/'packages/happy-app'))
            return state()
        with patch.object(r, '_process_cwd', side_effect=lambda pid: Path(state()['WorkingDirectory'])), \
                patch.multiple(p, state=state, ctl=ctl, live=live, probe=lambda *a:None, idle=lambda:None,
                            wait_port=lambda x:None), patch('time.sleep'):
            real = p.subprocess.run
            def run(cmd, **kw):
                if cmd[0] != 'git':
                    return real(cmd, **kw)
            with patch.object(p.subprocess, 'run', side_effect=run):
                a = self.make(5, '8989')
                a.baseline = 'd'*40
                m.run(a)
                a.action = 'accept'
                m.run(a)
                self.assertTrue((s.FIXED/('5'*40)).exists())
                self.assertTrue((s.FIXED/('d'*40)).exists())
                self.assertTrue((s.FIXED/('c'*40)).exists())
                for old_rev in ('a'*40, 'b'*40):
                    self.assertFalse((s.FIXED/old_rev).exists(), old_rev)
                self.assertEqual(pnpm_store.read_bytes(), b's' * 8192)
                self.assertEqual(len(list(p.OVERLAYS.glob('*.conf'))), 3)
                # Idempotent second maintain run reclaims 0.
                summary = r.maintain(apply=True)
                self.assertEqual(summary['reclaimedByCategory']['release:8989'], 0)
                # Rollback to kept previous version d*40 still works.
                a.action = 'rollback'
                self.rev = '5'*40
                m.run(a)
                live('d'*40)

    def test_failed_build_24h_retention_and_inflight_protection(self):
        now = 1_700_000_000.0
        builds = s.STATE / 'windows/builds'
        (s.STATE / 'windows').mkdir(parents=True)
        (s.STATE / 'windows/release.lock').touch()

        def mk(name, status_obj, age=0):
            d = builds / name
            art = d / 'artifact'
            art.mkdir(parents=True, mode=0o700)
            d.chmod(0o700)
            (art / 'payload.bin').write_bytes(b'x' * 4096)
            (d / 'build.log').write_text('log evidence')
            if status_obj is not None:
                m.write(d / 'build-status.json', status_obj)
            if age:
                ts = now - age
                os.utime(art, (ts, ts))
                os.utime(d, (ts, ts))
            return d

        recent_fail = mk('fail-recent', {'state': 'failed', 'failedAt': now - 3600})
        def failed(name, pid=99999999):
            return mk(name, dict(target='windows', request=name, sourceSHA='a'*40, pid=pid,
                                 state='failed', error='build error', failedAt=now-1))
        terminal = failed('terminal')
        live = failed('still-running', os.getpid())
        pinned = failed('pinned')
        (pinned/'.keep').touch()
        with patch.dict(os.environ, {'DOT_FAILED_RETENTION_HOURS':'1'}):
            self.assertNotIn(terminal/'artifact', s.failed_builds(['windows'],now=now)[0])
        self.assertIn(terminal/'artifact', s.failed_builds(['windows'],now=now)[0])
        old_fail = mk('fail-old', {'state': 'failed', 'failedAt': now - 90000})
        running = mk('active-build', {'state': 'building', 'pid': os.getpid(), 'startedAt': now - 90000})
        interrupted = mk('dead-build', {'state': 'building', 'pid': 99999999, 'startedAt': now - 90000})

        with patch.object(s, 'output', return_value=''):
            res1 = r.maintain(apply=True, now=now)
        self.assertTrue((recent_fail / 'artifact').exists())
        self.assertFalse((terminal/'artifact').exists())
        self.assertEqual(m.read(terminal/'build-status.json')['error'], 'build error')
        self.assertTrue((terminal/'build.log').exists())
        self.assertTrue((live/'artifact').exists())
        self.assertTrue((pinned/'artifact').exists())
        self.assertFalse((old_fail / 'artifact').exists())
        self.assertTrue((old_fail / 'build.log').exists())
        self.assertTrue((old_fail / 'build-status.json').exists())
        self.assertTrue((running / 'artifact').exists())
        # Interrupted build gets stamped failedAt on first sweep and kept for 24h.
        self.assertTrue((interrupted / 'artifact').exists())
        self.assertEqual(m.read(interrupted / 'build-status.json')['state'], 'failed')
        self.assertGreater(res1['reclaimedByCategory']['failed-builds'], 0)

        # After 24h+ from stamp, interrupted build artifact is reclaimed while log stays.
        with patch.object(s, 'output', return_value=''):
            res2 = r.maintain(apply=True, now=now + 90000)
        self.assertFalse((interrupted / 'artifact').exists())
        self.assertTrue((interrupted / 'build.log').exists())
        self.assertGreater(res2['reclaimedByCategory']['failed-builds'], 0)

    def test_web_assets_retry_receipt_hash(self):
        import gzip
        s.LIVE.mkdir()
        hold = '_expo/static/js/web/lib-' + 'a'*32 + '.js'
        expired = hold.replace('a'*32, 'b'*32)
        for name in (hold, expired):
            f = s.LIVE / name
            f.parent.mkdir(exist_ok=True, parents=True)
            f.write_text('hello')
            os.utime(f, (1, 1))
        (s.LIVE / 'index.html').write_text('3')
        for i in range(1, 4):
            rid = 'web-retry-case-' + str(i)
            folder = s.TESTLOOP / rid
            stage = folder / 'web-artifact'
            stage.mkdir(parents=True)
            folder.chmod(0o700)
            old = str(i - 1).encode()
            (folder / 'index.html').write_bytes(old)
            (folder / 'index.html.gz').write_bytes(gzip.compress(old))
            items = [dict(path=name, sha256=m.sha(s.LIVE / name), bytes=5)
                     for name in ([expired, hold] if i == 1 else [hold])]
            m.write(stage / 'manifest.json', items)
            base_receipt = folder / 'receipt.json'
            retry_receipt = folder / 'web-retry.json'
            body = dict(requestId=rid, component='web', artifact=str(stage), direction='forward',
                        status='deployed_pending_acceptance',
                        pins=dict(manifestSHA256=m.sha(stage / 'manifest.json')),
                        target=dict(indexSHA256=m.a.digest(str(i).encode())),
                        rollbackTarget=dict(indexSHA256=m.a.digest(old), assets=items[-1:]))
            m.write(base_receipt, dict(body, status='blocked' if i == 1 else body['status']))
            if i == 1:
                m.write(retry_receipt, body)
                retired = folder / 'retired.json'
                m.write(retired, dict(state='retired', hash=m.sha(retry_receipt), at=1000, scope='web'))
                os.utime(retired, (1, 1))
            else:
                m.write(folder / 'web-stage-result.json', dict(state='released', receiptSHA256=m.sha(base_receipt)))
        self.assertEqual(set(r.assets()), {s.LIVE / expired})

    def test_maintain_fault_isolation_and_low_space_alert(self):
        # Set up one locked target (windows) and one cleanable failed build (android).
        self.release(1, 'windows')
        (s.STATE / 'android').mkdir(parents=True)
        (s.STATE / 'android/release.lock').touch()
        d = s.STATE / 'android/builds/bad-1'
        (d / 'artifact').mkdir(parents=True, mode=0o700)
        d.chmod(0o700)
        (d / 'artifact/a.apk').write_bytes(b'1' * 2048)
        m.write(d / 'build-status.json', {'state': 'failed', 'failedAt': 100.0})

        (s.STATE / 'windows/release.lock').touch()
        with patch.object(s, 'output', return_value=''), \
             patch.dict(os.environ, {'DOT_LOW_SPACE_WARN_GIB': '200', 'DOT_LOW_SPACE_CRIT_GIB': '100'}), \
             patch.object(s, 'free', return_value=80 * 1024**3), \
             s.locked([s.STATE / 'windows/release.lock']):
            res = r.maintain(apply=True, now=200_000.0)
        self.assertTrue(any(x['category'] == 'release:windows' and '锁' in x['reason'] for x in res['skipped']))
        self.assertTrue(any(x['category'] == 'failed-builds' and x.get('target') == 'windows' for x in res['skipped']))
        self.assertFalse((d / 'artifact').exists())
        self.assertGreater(res['reclaimedByCategory']['failed-builds'], 0)
        self.assertEqual(res['lowSpace']['level'], 'critical')
        self.assertTrue(res['lowSpace']['lowSpace'])

    def test_tmpfs_switch_lock_creation(self):
        run_dir = self.root / 'run-user'
        run_dir.mkdir(mode=0o700)
        lock_path = run_dir / 'testloop-release-switch.lock'
        with patch.object(s, 'TMPFS_SWITCH_LOCK', lock_path):
            with s.locked([lock_path]):
                self.assertTrue(lock_path.is_file() and not lock_path.is_symlink())
            lock_path.unlink()
            # Symlink at lock path must be rejected.
            target = self.root / 'victim'
            target.write_text('x')
            lock_path.symlink_to(target)
            with self.assertRaises((OSError, ValueError)):
                with s.locked([lock_path]):
                    pass

    def test_expiry_and_stale_plan(self):
        parent = s.E2E[0]
        run = parent/'happy-test-demo'
        s.start_test(run)
        path = run/'runtime'
        (path/'out.cache').write_bytes(b'x')
        (run/'report.json').write_bytes(b'{}')
        (run/'proof.png').write_bytes(b'image')
        s.finish(run)
        (parent / 'unmarked').mkdir()
        s.start_test(parent/'happy-test-active')
        skipped = []
        self.assertFalse(s.tests(skipped=skipped))
        self.assertEqual([row['count'] for row in skipped], [1, 1, 1])
        with patch.object(s, 'DAY', 0):
            (run/'.keep').touch()
            self.assertFalse(s.tests())
            (run/'.keep').unlink()
            s.collect(s.tests)
            token = json.loads(self.log.getvalue().splitlines()[-1])['plan']
            self.assertEqual(list(s.tests()), [path])
            self.assertTrue(path.exists())
            with patch.object(s, 'idle', side_effect=ValueError('active')):
                with self.assertRaisesRegex(ValueError, 'active'):
                    s.collect(s.tests, token)
            self.assertGreater(s.collect(s.tests, token), 0)
            self.assertFalse(path.exists())
            self.assertFalse(s.tests())
            self.assertEqual((run/'report.json').read_bytes(), b'{}')
            self.assertEqual((run/'proof.png').read_bytes(), b'image')

    def test_e2e_never_enrol_history_or_remove_unknown_output(self):
        parent = s.E2E[0]
        old = parent/'happy-test-old'
        old.mkdir(parents=True, mode=0o700)
        (old/'.discard.json').write_text('{}')
        with self.assertRaises(FileExistsError):
            s.start_test(old)
        with patch.object(s, 'DAY', 0):
            self.assertFalse(s.tests())
        run = parent/'happy-test-new'
        s.start_test(run)
        path = run/'runtime'
        for name in ['report.json','proof.png','trace.zip','unknown','auth.tmp']:
            (path/name).touch()
            with self.assertRaisesRegex(ValueError, '证据'):
                s.finish(run)
            (path/name).unlink()
        (path/'out.cache').write_bytes(b'x')
        s.finish(run)
        with patch.object(s, 'DAY', 0):
            s.collect(s.tests)
            token = json.loads(self.log.getvalue().splitlines()[-1])['plan']
            (path/'out.cache').chmod(0o400)
            with self.assertRaisesRegex(ValueError, '过时'):
                s.collect(s.tests, token)
            os.link(path/'out.cache', parent/'ref')
            with self.assertRaisesRegex(ValueError, '共享'):
                s.collect(s.tests, automatic=True)
            (parent/'ref').unlink()
            (path/'escape').symlink_to(parent)
            with self.assertRaises(ValueError):
                s.collect(s.tests, automatic=True)
            (path/'escape').unlink()
            self.assertTrue(path.exists())
            self.assertTrue((old/'.discard.json').exists())
            other = parent/'happy-test-good'
            s.start_test(other)
            (other/'runtime'/'ok.tmp').touch()
            s.finish(other)
            held = []
            self.assertEqual(list(s.tests(held)), [other/'runtime'])
            self.assertTrue(any(row['path']==str(run) and '过时' in row['reason'] for row in held))

    def test_accepted_web_duplicate_requires_bound_proof_and_preserves_stage(self):
        a = self.make(1, 'web')
        root = s.TESTLOOP / a.request
        stage = root / 'web-artifact'
        stage.mkdir(parents=True)
        (stage / 'backup').write_bytes(b'kept')
        target = dict(indexSHA256='a'*64, sourceSHA=self.rev)
        receipt = root / 'receipt.json'
        m.write(receipt, dict(component='web', requestId=a.request, storageVersion=1, direction='forward',
                status='deployed_pending_acceptance', target=target, readback=target, artifact=str(stage),
                pins=dict(manifestSHA256=m.sha(a.out / 'manifest.json'))))
        pub = dict(target='web', request=a.request, sourceSHA=self.rev, seal=a.seal, receipt=m.sha(receipt))
        m.write(a.out / 'published.json', pub)
        proof = dict(state='released', id=a.request, sourceSHA=self.rev, receiptSHA256=pub['receipt'])
        marker = root / 'web-stage-result.json'
        plan = lambda: r.redundant('web', time.time() + 3601, [])
        self.assertFalse(plan())
        for bad in [dict(id='another'), dict(state='review'), dict(receiptSHA256='changed')]:
            marker.write_text(json.dumps({**proof, **bad}))
            self.assertFalse(plan())
        marker.write_text(json.dumps(proof))
        self.assertFalse(r.redundant('web', time.time(), []))
        (root / '.keep').touch()
        self.assertFalse(plan())
        (root / '.keep').unlink()
        self.assertEqual(set(plan()), {a.out / 'artifact'})
        (a.out / 'artifact' / 'file').write_text('unsaved')
        self.assertFalse(plan())
        (a.out / 'artifact' / 'file').write_text(self.rev)
        estimate = s.collect(plan, return_details=True)['estimatedBytes']
        self.assertGreater(estimate, 0)
        self.assertEqual(s.collect(plan, automatic=True), estimate)
        self.assertEqual(s.collect(plan, automatic=True), 0)
        self.assertEqual((stage / 'backup').read_bytes(), b'kept')
        self.assertTrue(receipt.exists() and marker.exists() and (a.out / 'release.json').exists())

    def test_web_cache_and_backup(self):
        import gzip
        s.LIVE.mkdir()
        hold = '_expo/static/js/web/lib-'+'a'*32+'.js'
        expired = hold.replace('a'*32, 'b'*32)
        for name in [hold, expired, 'assets/android/keep.apk']:
            f = s.LIVE/name
            f.parent.mkdir(exist_ok=True, parents=True)
            f.write_text('hello')
            os.utime(f, (1,1))
        (s.LIVE/'index.html').write_text('3')
        for i in range(1,4):
            rid = 'web-test-' + str(i)
            folder = s.TESTLOOP/rid
            stage = folder/'web-artifact'
            stage.mkdir(parents=True)
            folder.chmod(0o700)
            old = str(i-1).encode()
            (folder/'index.html').write_bytes(old)
            (folder/'index.html.gz').write_bytes(gzip.compress(old))
            items = [dict(path=name, sha256=m.sha(s.LIVE/name), bytes=5)
                     for name in ([expired, hold, 'assets/android/keep.apk'] if i==1 else [hold])]
            m.write(stage/'manifest.json', items)
            receipt = folder/'receipt.json'
            m.write(receipt, dict(requestId=rid, component='web', artifact=str(stage), direction='forward',
                    status='deployed_pending_acceptance', pins=dict(manifestSHA256=m.sha(stage/'manifest.json')),
                    target=dict(indexSHA256=m.a.digest(str(i).encode())), rollbackTarget=dict(
                    indexSHA256=m.a.digest(old), assets=items[-1:])))
            m.write(folder/'web-stage-result.json',dict(state='released', receiptSHA256=m.sha(receipt)))
            if i==1:
                retired = folder/'retired.json'
                m.write(retired,dict(state='retired', hash=m.sha(receipt), at=1000, scope='web'))
        self.assertFalse(r.assets())  # even an old file cannot expire before its last reference
        os.utime(retired, (1,1))
        self.assertEqual(set(r.assets()), {s.LIVE/expired})
        good = (folder/'index.html').read_bytes()
        (folder/'index.html').write_bytes(b'invalid')
        with self.assertRaisesRegex(ValueError, '冷备'):
            s.collect(r.assets, automatic=True)
        (folder/'index.html').write_bytes(good)
        self.assertGreater(s.collect(r.assets, automatic=True), 0)
        self.assertFalse((s.LIVE/expired).exists())
        self.assertTrue((s.LIVE/hold).exists())
        self.assertTrue((s.LIVE/'assets/android/keep.apk').exists())

    def test_ota_retains_source_and_checks_remote_chain(self):
        versions = []
        def group(i):
            return dict(group=str(i), id='id-'+str(i), gitCommitHash=str(i)*40)
        for i in range(1,5):
            a = self.make(i,'ios-ota')
            path = r.receipt(a.target, a.request)
            m.write(path, dict(before=group(i-1), after=group(i), seal=a.seal))
            r.published(a,m.read(a.out/'release.json'))
            r.confirm(a)
            versions.append(a)
        with patch.object(r, 'ota_history', return_value=['4','3','2','1']):
            self.assertEqual(set(r.redundant('ios-ota',time.time(),[])), {versions[0].out/'artifact'})
        with patch.object(r, 'ota_history', side_effect=ValueError('offline')):
            self.assertFalse(r.redundant('ios-ota',time.time(),[]))
        a.remote = [group(4),group(3)]
        with self.assertRaisesRegex(ValueError, 'OTA'):
            r.collect(a, True)
        a.remote.append(group(2))
        self.assertGreater(r.collect(a, True),0)
        self.assertFalse((versions[0].out/'artifact').exists())
        for v in versions[1:]:
            self.assertTrue((v.out/'artifact').exists())
        new = dict(group(3),group='restored', id='new-id')
        m.write(path.with_suffix('.rollback.json'),dict(after=new, seal=a.seal, receipt=m.sha(path)))
        parent=r.receipt(a.target, versions[2].request)
        self.assertTrue(r.matches(parent,m.read(parent),new))
        self.assertFalse(r.matches(parent,m.read(parent),dict(new,id='unknown')))

    def test_container_scope(self):
        cid = 'a'*64
        item = dict(Id=cid, Name='/happy-test-demo', Mounts=[], SizeRw=100,
                    HostConfig=dict(RestartPolicy=dict(Name='no')),
                    Config=dict(Labels={'com.prophetw.happy.disposable':'e2e-v1'}),
                    State=dict(Status='exited', Running=False, ExitCode=0, FinishedAt='2020-01-01T00:00:00Z'))
        def query(*cmd):
            return cid if cmd[1]=='ps' else json.dumps([item])
        with patch.object(s, 'output', side_effect=query), patch.object(s.subprocess, 'run') as rm:
            s.containers(None)
            token=json.loads(self.log.getvalue().splitlines()[-1])['plan']
            item['Mounts'] = [{}]
            with self.assertRaises(ValueError):
                s.containers(token)
            rm.assert_not_called()
            item['Mounts'] = []
            s.containers(token)
            rm.assert_called_once_with(['docker','rm',cid], check=True)

    def test_legacy_quick_8989_failed_builds_and_orphan_8989_releases(self):
        s.FIXED.mkdir(exist_ok=True)
        p.OVERLAYS.mkdir(exist_ok=True)
        for lock in [self.root/'workspace-gray-x/happy-workspace-owner-8989-release.lock',
                     self.root/'happy-web-static-publish.lock', self.root/'testloop-release-switch.lock']:
            lock.parent.mkdir(parents=True, exist_ok=True)
            lock.touch()

        c1, c2, c3 = '1'*40, '2'*40, '3'*40
        def mk_fixed(rev):
            d = s.FIXED / rev
            d.mkdir(mode=0o700)
            (d / 'file').write_bytes(b'x' * 4096)
            (d / 'source-sha').write_text(rev + '\n')
            (d / 'fixed-entry.sha256').write_text(m.sha(d / 'file') + '  file\n')
            return d

        dest3 = mk_fixed(c3)
        drop3 = p.OVERLAYS / '~000003-happy-live.conf'
        drop3.write_text(p.overlay(dest3))

        # 1. Legacy unpublished quick-8989-* build (>24h, missing build-status.json, contains broken internal symlink)
        now = 1_700_000_000.0
        old_now = now - 90000
        builds_dir = s.STATE / '8989/builds'
        builds_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        old_build = builds_dir / ('quick-8989-' + c1[:12])
        (old_build / 'artifact').mkdir(parents=True, mode=0o700)
        old_build.chmod(0o700)
        (old_build / 'artifact/payload.bin').write_bytes(b'y' * 4096)
        os.symlink('missing-internal-target', old_build / 'artifact/broken-link')
        m.write(old_build / 'release.json', dict(target='8989', sourceSHA=c1))
        os.utime(old_build / 'artifact', (old_now, old_now))
        os.utime(old_build / 'release.json', (old_now, old_now))
        os.utime(old_build, (old_now, old_now))

        # 1b. Legacy quick-8989-* build with external symlink must be skipped without blocking clean sibling builds.
        outside_target = self.root / 'outside-protected-file'
        outside_target.write_text('keep-me')
        c0 = '0' * 40
        bad_build = builds_dir / ('quick-8989-' + c0[:12])
        (bad_build / 'artifact').mkdir(parents=True, mode=0o700)
        bad_build.chmod(0o700)
        os.symlink(str(outside_target), bad_build / 'artifact/ext-link')
        m.write(bad_build / 'release.json', dict(target='8989', sourceSHA=c0))
        os.utime(bad_build / 'artifact', (old_now, old_now))
        os.utime(bad_build / 'release.json', (old_now, old_now))
        os.utime(bad_build, (old_now, old_now))

        # 2. Recent unpublished quick-8989-* build (<24h) -> must be retained.
        recent_build = builds_dir / ('quick-8989-' + c2[:12])
        (recent_build / 'artifact').mkdir(parents=True, mode=0o700)
        recent_build.chmod(0o700)
        (recent_build / 'artifact/payload.bin').write_bytes(b'z' * 4096)
        m.write(recent_build / 'release.json', dict(target='8989', sourceSHA=c2))
        os.utime(recent_build / 'artifact', (now - 3600, now - 3600))
        os.utime(recent_build / 'release.json', (now - 3600, now - 3600))
        os.utime(recent_build, (now - 3600, now - 3600))

        # 3. Orphan unactivated 8989 release (>24h, no drop-in, no receipt, ancestor of live c3).
        orphan_dir = mk_fixed(c1)
        os.utime(orphan_dir / 'fixed-entry.sha256', (old_now, old_now))
        os.utime(orphan_dir, (old_now, old_now))

        # 4. Recent orphan unactivated 8989 release (<24h) -> must be retained.
        recent_orphan = mk_fixed(c2)
        os.utime(recent_orphan / 'fixed-entry.sha256', (now - 3600, now - 3600))
        os.utime(recent_orphan, (now - 3600, now - 3600))

        fake_state = {
            'ActiveState': 'active',
            'WorkingDirectory': str(dest3 / 'packages/happy-app'),
            'ExecStart': f'/usr/bin/python3 -I {dest3}/launch-8989.py',
            'DropInPaths': str(drop3),
            'MainPID': str(os.getpid()),
            'InvocationID': 'live-inv',
            'NRestarts': '0',
        }
        with patch.object(p, 'state', return_value=fake_state), \
             patch.object(s, 'output', return_value=''):
            # Dry-run preview must not delete anything.
            prev_summary = r.maintain(apply=False, now=now)
            self.assertGreater(prev_summary['estimatedByCategory']['failed-builds'], 0, prev_summary)
            self.assertGreater(prev_summary['estimatedByCategory']['orphan-8989'], 0, prev_summary)
            self.assertEqual(prev_summary['reclaimedBytes'], 0)
            self.assertTrue((old_build / 'artifact').exists())
            self.assertTrue(orphan_dir.exists())

            # Apply reclaims only >24h failed quick-8989 artifact and >24h orphan release.
            apply_summary = r.maintain(apply=True, now=now)
            self.assertGreater(apply_summary['reclaimedByCategory']['failed-builds'], 0, apply_summary)
            self.assertGreater(apply_summary['reclaimedByCategory']['orphan-8989'], 0, apply_summary)
            self.assertFalse((old_build / 'artifact').exists())
            self.assertTrue((old_build / 'release.json').exists())
            self.assertTrue((bad_build / 'artifact').exists())
            self.assertEqual(outside_target.read_text(), 'keep-me')
            self.assertTrue((recent_build / 'artifact').exists())
            self.assertFalse(orphan_dir.exists())
            self.assertTrue(recent_orphan.exists())
            self.assertTrue(dest3.exists())

            # Idempotent second run reclaims 0.
            repeat_summary = r.maintain(apply=True, now=now)
            self.assertEqual(repeat_summary['reclaimedByCategory']['failed-builds'], 0)
            self.assertEqual(repeat_summary['reclaimedByCategory']['orphan-8989'], 0)

    def test_windows_web_assets_rotation_and_protection(self):
        s.LIVE.mkdir(parents=True)
        win_dir = s.LIVE / 'assets/windows'
        win_dir.mkdir(parents=True)
        (s.LIVE / '_expo/static/js/web').mkdir(parents=True)
        now = 1_800_000_000.0
        old_ts = now - 90_000
        recent_ts = now - 3_600

        vers = [f'0.5.0-win-native+{i:012x}' for i in range(1, 7)]
        for idx, ver in enumerate(vers):
            for fname in (
                f'happy-client-worker-{ver}-win-x64.zip',
                f'happy-worker-wsl2-runtime-{ver}-linux-x64.tar.gz',
            ):
                f = win_dir / fname
                f.write_bytes(b'w' * 8192)
                ts = recent_ts if idx == 5 else (old_ts + idx * 100)
                os.utime(f, (ts, ts))
        # Unrelated file in assets/windows must never be touched
        other = win_dir / 'README-manual.txt'
        other.write_text('keep')
        os.utime(other, (old_ts, old_ts))

        # Live index.html references JS bundle containing vers[0] (even though it's oldest!)
        live_js = s.LIVE / '_expo/static/js/web/entry-live.js'
        live_js.write_text(f'url="/happy/assets/windows/happy-client-worker-{vers[0]}-win-x64.zip"')
        (s.LIVE / 'index.html').write_text('<script src="/happy/_expo/static/js/web/entry-live.js"></script>')

        # Active non-retired TestLoop receipt references vers[1] in its rollbackTarget
        rid = 'web-win-keep-1'
        rdir = s.TESTLOOP / rid
        rdir.mkdir(parents=True, mode=0o700)
        rb_js = s.LIVE / '_expo/static/js/web/entry-rb.js'
        rb_js.write_text(f'url="/happy/assets/windows/happy-client-worker-{vers[1]}-win-x64.zip"')
        m.write(rdir / 'receipt.json', dict(
            component='web', requestId=rid,
            rollbackTarget=dict(assets=[dict(path='_expo/static/js/web/entry-rb.js')]),
        ))

        # Newest 3 (vers[3], vers[4], vers[5]) are kept by keep_versions('windows') == 3.
        # Only vers[2] is unreferenced, older than newest 3, and >= 24h!
        with patch.object(r.a, 'windows_downloads', return_value={}):
            jobs, skipped = r.windows_web_assets(now=now)
            names = {p.name for p in jobs}
            self.assertEqual(names, {
                f'happy-client-worker-{vers[2]}-win-x64.zip',
                f'happy-worker-wsl2-runtime-{vers[2]}-linux-x64.tar.gz',
            })
            # Apply via s.collect and verify idempotency
            removed = s.collect(lambda: r.windows_web_assets(now=now)[0], automatic=True)
            self.assertGreater(removed, 0)
            for kept_v in (vers[0], vers[1], vers[3], vers[4], vers[5]):
                self.assertTrue((win_dir / f'happy-client-worker-{kept_v}-win-x64.zip').exists(), kept_v)
            self.assertTrue(other.exists())
            self.assertEqual(r.windows_web_assets(now=now)[0], {})

    def test_happy_build_full_dir_cleanup_and_live_dev_8989_retire_and_manifest_gzip(self):
        import gzip
        now = 1_800_000_000.0
        old_ts = now - 90_000
        # 1. Clean happy-build-* temp clone (even after node_modules removed, with broken internal pnpm symlink + .git)
        win_builds = s.STATE / 'windows/builds'
        win_builds.mkdir(parents=True, mode=0o700)
        (s.STATE / 'windows/release.lock').touch()
        hb = win_builds / 'happy-build-abcd1234'
        src = hb / 'src'
        (src / '.git').mkdir(parents=True, mode=0o700)
        hb.chmod(0o700)
        (src / 'packages/a/node_modules/.bin').mkdir(parents=True)
        (src / 'file.ts').write_bytes(b'x' * 8192)
        os.symlink('../../../node_modules/missing-bin', src / 'packages/a/node_modules/.bin/tool')
        os.utime(src, (old_ts, old_ts))
        os.utime(hb, (old_ts, old_ts))

        def fake_git(cmd, *args, cwd=None):
            if cmd == 'rev-parse':
                return '1' * 40
            if cmd == 'remote':
                return str(m.ROOT)
            return ''

        with patch.object(m, 'git', side_effect=fake_git):
            jobs, skipped = s.failed_builds(['windows'], now=now)
            self.assertIn(hb, jobs, skipped)
            removed = s.collect(lambda: s.failed_builds(['windows'], now=now)[0], automatic=True)
            self.assertGreater(removed, 0)
            self.assertFalse(hb.exists())

        # 2. Live-dev 8989 retires >=24h legacy fixed dirs + shadowed drop-in while protecting ~999999-happy-dev-live.conf
        #    and losslessly gzips retired >1 MiB manifest.json
        s.FIXED.mkdir(exist_ok=True)
        p.OVERLAYS.mkdir(exist_ok=True)
        for lock in [self.root/'workspace-gray-x/happy-workspace-owner-8989-release.lock',
                     self.root/'happy-web-static-publish.lock', self.root/'testloop-release-switch.lock']:
            lock.parent.mkdir(parents=True, exist_ok=True)
            lock.touch()
        old_rev = 'a' * 40
        rec_rev = 'b' * 40
        for rev, ts in ((old_rev, old_ts), (rec_rev, now - 3600)):
            d = s.FIXED / rev
            d.mkdir(mode=0o700)
            (d / 'file').write_bytes(b'y' * 8192)
            (d / 'source-sha').write_text(rev + '\n')
            (d / 'fixed-entry.sha256').write_text(m.sha(d / 'file') + '  file\n')
            os.utime(d / 'fixed-entry.sha256', (ts, ts))
            os.utime(d, (ts, ts))
        old_drop = p.OVERLAYS / '~000010-old.conf'
        old_drop.write_text(p.overlay(s.FIXED / old_rev))
        live_drop = p.OVERLAYS / '~999999-happy-dev-live.conf'
        live_drop.write_text('[Service]\nWorkingDirectory=/repo/packages/happy-app\n')

        # Retired 8989 build with large >1 MiB manifest.json and no artifact/fixed dir
        b_dir = s.STATE / '8989/builds/quick-8989-cccccccccccc'
        b_dir.mkdir(parents=True, mode=0o700)
        big_manifest = json.dumps([{'path': f'f{i}.js', 'sha256': '0'*64} for i in range(18000)]).encode()
        self.assertGreater(len(big_manifest), 1024 * 1024)
        (b_dir / 'manifest.json').write_bytes(big_manifest)
        m.write(b_dir / 'release.json', dict(target='8989', sourceSHA='c'*40))
        os.utime(b_dir / 'manifest.json', (old_ts, old_ts))

        fake_live_state = {
            'ActiveState': 'active',
            'WorkingDirectory': str((m.ROOT / 'packages/happy-app').resolve()),
            'ExecStart': f'/usr/bin/python3 -I -B {m.ROOT}/scripts/release/launch-8989.py',
            'DropInPaths': f'{old_drop} {live_drop}',
            'MainPID': str(os.getpid()),
        }
        with patch.object(p, 'state', return_value=fake_live_state), \
             patch.object(p, 'ctl', return_value=''), \
             patch.object(s, '_is_8989_live_dev', return_value=True), \
             patch.object(s, 'output', return_value=''):
            res = r.maintain(apply=True, now=now)
            self.assertFalse((s.FIXED / old_rev).exists())
            self.assertFalse(old_drop.exists())
            self.assertTrue((s.FIXED / rec_rev).exists())
            self.assertTrue(live_drop.exists())
            self.assertFalse((b_dir / 'manifest.json').exists())
            self.assertTrue((b_dir / 'manifest.json.gz').is_file())
            self.assertEqual(gzip.decompress((b_dir / 'manifest.json.gz').read_bytes()), big_manifest)
            self.assertGreater(res['reclaimedByCategory']['8989-manifests'], 500_000)
            self.assertTrue(any(x['category'] == 'release:8989' and 'live-dev' in x['reason'] for x in res['skipped']))

    def test_unpublished_8989_recent_count_cap_and_retention_commitments(self):
        now = time.time()
        shas = [f'{i}' * 40 for i in range(1, 5)]
        builds = []
        for idx, commit in enumerate(shas[:3]):
            self.rev = commit
            a = self.make(idx + 1, '8989')
            ts = now - (3 - idx) * 600  # idx=0 oldest, idx=2 newest, all < 24h
            s.record_build_status(a.out, state='built', target='8989', request=a.request,
                                  finishedAt=ts, sourceSHA=commit, seal=a.seal)
            os.utime(a.out / 'build-status.json', (ts, ts))
            builds.append((a, commit))

        with patch.object(s, '_live_8989_commit', return_value=shas[3]), \
             patch.object(s, '_referenced_8989_commits', return_value=set()), \
             patch.object(s, '_quick_release_lock_busy', return_value=False), \
             patch.object(s, 'low_space_status', return_value={'level': 'ok', 'lowSpace': False}):
            # Default keep=2 under normal space: oldest of 3 (<24h) is reclaimed; newest 2 retained!
            jobs, _ = s.failed_builds(['8989'], now=now, quick_locked=True)
            self.assertEqual(set(jobs), {builds[0][0].out / 'artifact'})
            # Single-build re-check (only=bp) agrees 100% with full scan!
            single, _ = s.failed_builds(['8989'], now=now, only=builds[0][0].out / 'artifact', quick_locked=True)
            self.assertEqual(set(single), {builds[0][0].out / 'artifact'})
            removed = s.collect(lambda: s.failed_builds(['8989'], now=now, only=builds[0][0].out / 'artifact', quick_locked=True)[0], automatic=True)
            self.assertGreater(removed, 0)
            self.assertFalse((builds[0][0].out / 'artifact').exists())
            self.assertTrue((builds[1][0].out / 'artifact').exists())
            self.assertTrue((builds[2][0].out / 'artifact').exists())
            # With 2 remaining under normal space, both retain their 24h window.
            self.assertEqual(s.failed_builds(['8989'], now=now, quick_locked=True)[0], {})

        # Under critical low space (default keep=1): 2nd newest is reclaimed, newest 1 still keeps 24h window!
        with patch.object(s, '_live_8989_commit', return_value=shas[3]), \
             patch.object(s, '_referenced_8989_commits', return_value=set()), \
             patch.object(s, '_quick_release_lock_busy', return_value=False), \
             patch.object(s, 'low_space_status', return_value={'level': 'critical', 'lowSpace': True}):
            # Live-referenced commit must NEVER be reclaimed by count cap.
            with patch.object(s, '_referenced_8989_commits', return_value={builds[1][1]}):
                self.assertEqual(s.failed_builds(['8989'], now=now, quick_locked=True)[0], {})
            jobs_crit, _ = s.failed_builds(['8989'], now=now, quick_locked=True)
            self.assertEqual(set(jobs_crit), {builds[1][0].out / 'artifact'})
            removed2 = s.collect(lambda: s.failed_builds(['8989'], now=now, only=builds[1][0].out / 'artifact', quick_locked=True)[0], automatic=True)
            self.assertGreater(removed2, 0)
            self.assertFalse((builds[1][0].out / 'artifact').exists())
            self.assertTrue((builds[2][0].out / 'artifact').exists())
            # Repeat run is idempotent; newest 1 stays protected until 24h.
            self.assertEqual(s.failed_builds(['8989'], now=now, quick_locked=True)[0], {})
            # After 24h, newest 1 expires normally.
            self.assertEqual(set(s.failed_builds(['8989'], now=now + 90000, quick_locked=True)[0]), {builds[2][0].out / 'artifact'})


if __name__ == '__main__':
    unittest.main()
