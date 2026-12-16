"""All fixtures live below TemporaryDirectory. No real Docker, systemd, Expo or deployment calls."""
from contextlib import ExitStack, redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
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
            (tree/'fixed-entry.sha256').write_text(m.sha(tree/'file')+'  file\n')
        (out / 'source-sha').write_text(self.rev)
        m.write(out / 'manifest.json', m.inventory(tree))
        meta = dict(target=target, sourceSHA=self.rev, lock=m.sha(m.ROOT / 'pnpm-lock.yaml'),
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
        (baseline/'fixed-entry.sha256').write_text(m.sha(baseline/'file')+'  file\n')
        (p.OVERLAYS/'~000000-base.conf').write_text(p.overlay(baseline))
        self.pid = 0
        def state():
            drops = sorted(p.OVERLAYS.glob('*.conf'))
            config = dict(line.split('=',1) for line in drops[-1].read_text().splitlines() if '=' in line)
            return dict(config, ActiveState='active', MainPID=str(self.pid), InvocationID='id'+str(self.pid),
                        DropInPaths=' '.join(map(str,drops)))
        def ctl(action, *args):
            if action == 'restart':
                self.pid += 1
            return str(state())
        def live(commit):
            self.assertEqual(state()['WorkingDirectory'],str(s.FIXED/commit/'packages/happy-app'))
            return state()
        with patch.multiple(p, state=state, ctl=ctl, live=live, probe=lambda *a:None, idle=lambda:None,
                            wait_port=lambda x:None), patch('time.sleep'):
            # All simulated commits use a private Git ancestry check.
            real = p.subprocess.run
            def run(cmd, **kw):
                if cmd[0] != 'git':
                    return real(cmd, **kw)
            with patch.object(p.subprocess, 'run', side_effect=run):
                versions = [self.release(i,'8989') for i in range(1,6)]
                self.assertFalse((s.FIXED/('2'*40)).exists())
                for i in (5,4):
                    a = versions[i-1]
                    self.rev = str(i)*40
                    a.action='rollback'
                    m.run(a)
                    live(str(i-1)*40)

    def test_expiry_and_stale_plan(self):
        parent = s.E2E[0]
        path = parent/'happy-test-demo'
        path.mkdir(parents=True, mode=0o700)
        (path/'out.log').write_bytes(b'x')
        s.finish(path)
        self.assertFalse(s.tests())
        with patch.object(s, 'DAY', 0):
            s.collect(s.tests)
            token = json.loads(self.log.getvalue().splitlines()[-1])['plan']
            (path/'out.log').chmod(0o400)
            with self.assertRaisesRegex(ValueError, '过时'):
                s.collect(s.tests, token)
            os.link(path/'out.log', parent/'ref')
            with self.assertRaisesRegex(ValueError, '共享'):
                s.collect(s.tests, automatic=True)
            (parent/'ref').unlink()
            (path/'escape').symlink_to(parent)
            with self.assertRaises(ValueError):
                s.collect(s.tests, automatic=True)
            (path/'escape').unlink()
            self.assertGreater(s.collect(s.tests, automatic=True), 0)
            self.assertFalse(path.exists())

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


if __name__ == '__main__':
    unittest.main()
