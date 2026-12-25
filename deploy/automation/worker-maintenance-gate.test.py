"""Run as an unprivileged systemd user unit. All writes go to a private fixture."""
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import socket
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load('worker-maintenance-gate')
wr = load('worker-release')
installer = load('install-worker-maintenance')


def make_cfg(directory, lock, *, uid=1000, gid=1000, group='dev', send_sigkill='no',
             node='/home/dev/.local/share/pnpm/nodejs/22.22.0/bin/node'):
    return {
        'schemaVersion': 1,
        'unit': 'happy-automation-worker.service',
        'user': 'dev',
        'group': group,
        'uid': uid,
        'gid': gid,
        'home': '/home/dev',
        'killMode': 'process',
        'noNewPrivileges': 'yes',
        'sendSIGKILL': send_sigkill,
        'dropinDir': str(directory),
        'workerConfig': '/etc/happy-control/worker.json',
        'workerEntry': 'packages/happy-cli/bin/happy-control-worker.mjs',
        'nodeExecutable': node,
        'releaseRoot': '/home/dev/.local/share/happy-automation/releases',
        'lock': str(lock),
        'locks': [{'path': str(lock), 'expectedUid': 0}],
    }


class GateTest(unittest.TestCase):
    def test_template_and_scope(self):
        cfg = make_cfg(Path('/etc/systemd/system/happy-automation-worker.service.d'),
                       Path('/var/lib/happy-automation-maintenance/.worker-release.lock'))
        name = '~000034-next.conf'
        for release in ('../outside', 'x\nUser=root', 'x%u', 'x;id', '/bin/sh', 'a b', 'x$USER'):
            with self.assertRaisesRegex(RuntimeError, 'INVALID_RELEASE'):
                gate.render(name, release, 'a' * 40, cfg)
        for path in ('../' + name, 'worker.service', '~000034-x.conf\n'):
            with self.assertRaisesRegex(RuntimeError, 'INVALID_RELEASE'):
                gate.render(path, 'next', 'a' * 40, cfg)
        self.assertNotIn(b'User=', gate.render(name, 'next', 'a' * 40, cfg))
        self.assertRaises(RuntimeError, gate.render, name, 'next', 'b' * 39, cfg)

        pnpm_node = '/home/dev/.local/share/pnpm/global/v11/233-18df3ccf8c190026-0/node_modules/.pnpm/node@runtime+24.22.0/node_modules/node/bin/node'
        cfg2 = make_cfg(Path('/etc/systemd/system/happy-automation-worker.service.d'),
                        Path('/var/lib/happy-automation-maintenance/.worker-release.lock'),
                        uid=1001, gid=1002, group='', send_sigkill='yes', node=pnpm_node)
        validated = gate.validate_config(cfg2, check_passwd=False)
        self.assertEqual(validated['uid'], 1001)
        self.assertEqual(validated['gid'], 1002)
        self.assertEqual(validated['group'], '')
        self.assertEqual(validated['sendSIGKILL'], 'yes')
        rendered = gate.render(name, 'minineo-auto-6330a945', 'c' * 40, validated)
        self.assertIn(pnpm_node.encode(), rendered)

    def test_validate_config_rejects_unsafe_values(self):
        base = make_cfg(Path('/etc/systemd/system/happy-automation-worker.service.d'),
                        Path('/var/lib/happy-automation-maintenance/.worker-release.lock'))
        for field, bad_value in (
            ('unit', 'other.service\n'),
            ('user', 'root;id'),
            ('uid', 0),
            ('group', 'bad group'),
            ('killMode', 'control-group'),
            ('noNewPrivileges', 'no'),
            ('sendSIGKILL', 'maybe'),
            ('dropinDir', '/etc/systemd/system/other.service.d'),
            ('workerEntry', '../evil.mjs'),
            ('nodeExecutable', '/usr/bin/node;id'),
            ('nodeExecutable', '/usr/bin/node%h'),
            ('releaseRoot', '/home/dev/../tmp/releases'),
            ('locks', [{'path': '/tmp/lock', 'expectedUid': 1000}]),
        ):
            broken = dict(base)
            broken[field] = bad_value
            with self.assertRaisesRegex(RuntimeError, 'INVALID_CONFIG'):
                gate.validate_config(broken, check_passwd=False)

    def test_socket_protocol_locks_restart_and_rollback(self):
        for profile in (
            dict(uid=1000, gid=1000, group='dev', send_sigkill='no',
                 node='/home/dev/.local/share/pnpm/nodejs/22.22.0/bin/node'),
            dict(uid=1001, gid=1002, group='', send_sigkill='yes',
                 node='/home/dev/.local/share/pnpm/global/v11/233-18df3ccf8c190026-0/node_modules/.pnpm/node@runtime+24.22.0/node_modules/node/bin/node'),
        ):
            with self.subTest(uid=profile['uid']):
                peer, client = socket.socketpair()
                with tempfile.TemporaryDirectory() as tmp, peer, client:
                    directory = Path(tmp)
                    directory.chmod(0o755)
                    previous = directory / '~000033-before.conf'
                    previous.write_text('prior')
                    previous.chmod(0o644)
                    lock = directory / 'lock'
                    lock.touch()
                    cfg = make_cfg(directory, lock, **profile)
                    orig_stat = Path.stat
                    orig_lstat = Path.lstat

                    def owned(p, *a, **kw):
                        fields = list(orig_stat(p, *a, **kw))
                        fields[4] = 0
                        return os.stat_result(fields)

                    def owned_lstat(p):
                        fields = list(orig_lstat(p))
                        fields[4] = 0
                        return os.stat_result(fields)

                    candidate = directory / '~000034-next.conf'
                    args = [candidate.name, 'next', 'a' * 40]
                    args.append(hashlib.sha256(gate.render(*args, cfg)).hexdigest())
                    calls = []

                    def ctl(*command):
                        calls.append(command)
                        if command[0] == 'show':
                            return (f'User=dev\nGroup={profile["group"]}\nKillMode=process\n'
                                    f'SendSIGKILL={profile["send_sigkill"]}\nNoNewPrivileges=yes\n'
                                    'MainPID=0\nActiveState=inactive')

                    def run(*requests):
                        raw = b''.join((r if isinstance(r, bytes) else json.dumps(r).encode()) + b'\n' for r in requests)
                        result = []
                        gate.serve(peer, io.BytesIO(raw), result.append, cfg=cfg)
                        return result

                    original_read = Path.read_text

                    def cgroup(p):
                        if str(p) == f'/proc/{os.getpid()}/cgroup':
                            return (f'0::/user.slice/user-{profile["uid"]}.slice/user@{profile["uid"]}.service/'
                                    'app.slice/happy-automation-maintenance-next.service')
                        return original_read(p)

                    peercred_bytes = __import__('struct').pack('3i', os.getpid(), profile['uid'], profile['gid'])
                    orig_getsockopt = socket.socket.getsockopt

                    def fake_getsockopt(sock, level, optname, buflen=0):
                        if level == socket.SOL_SOCKET and optname == socket.SO_PEERCRED:
                            return peercred_bytes
                        return orig_getsockopt(sock, level, optname, buflen)

                    with patch.object(gate, 'ctl', ctl), patch.object(Path, 'stat', owned), \
                         patch.object(Path, 'lstat', owned_lstat), \
                         patch.object(Path, 'read_text', cgroup), \
                         patch.object(gate.os, 'fstat', lambda fd: owned(lock)), \
                         patch.object(socket.socket, 'getsockopt', fake_getsockopt):
                        with lock.open('rb') as fd:
                            fcntl.flock(fd, fcntl.LOCK_EX)
                            self.assertEqual(run(), [{'error': 'RELEASE_LOCK_BUSY'}])
                        self.assertEqual(run(b'{bad-json')[-1]['error'], 'JSONDecodeError')
                        self.assertEqual(run(['unknown'])[-1]['error'], 'STOP_REQUIRED')
                        self.assertEqual(run(['stop', '1', 'wrong'])[-1]['error'], 'WORKER_CHANGED')
                        self.assertEqual(run(['start'])[-1]['error'], 'STOP_REQUIRED')
                        self.assertEqual(run(['validate', *args[:3], 'bad'])[-1]['error'], 'DROPIN_TEMPLATE_MISMATCH')
                        self.assertEqual(run(['validate', *args[:3]])[-1]['error'], 'INVALID_ACTION')
                        stop = ['stop', '0', '']
                        self.assertEqual(run(stop, ['unknown'])[-1]['error'], 'INVALID_ACTION')
                        self.assertEqual(run(['validate', *args], stop, ['install', *args, {}],
                                             ['reload'], ['start'])[1:], [True] * 5)
                        self.assertEqual(run(['hashes'])[-1][str(candidate)], args[3])
                        self.assertEqual(run(stop, ['remove', *args, {}])[-1]['error'], 'DROPIN_OWNERSHIP_CHANGED')
                        info = candidate.stat()
                        identity = dict(dev=info.st_dev, ino=info.st_ino)
                        self.assertEqual(run(stop, ['remove', *args, identity], ['reload'], ['start'])[-3:], [True] * 3)
                        self.assertEqual(previous.read_text(), 'prior')
                        self.assertFalse(candidate.exists())
                        self.assertEqual(calls.count(('start', cfg['unit'])), 2)

                        # Wrong peer UID is rejected before acquiring lock.
                        wrong_peercred = __import__('struct').pack('3i', os.getpid(), profile['uid'] + 1, profile['gid'])
                        with patch.object(socket.socket, 'getsockopt', lambda *a, **k: wrong_peercred):
                            with self.assertRaisesRegex(RuntimeError, 'INVALID_PEER'):
                                run(['hashes'])

                        # Non-isolated cgroup is rejected for mutating actions.
                        with patch.object(Path, 'read_text', lambda p: '0::/user.slice/user-1000.slice/session.scope'):
                            self.assertEqual(run(stop)[-1]['error'], 'ISOLATED_USER_UNIT_REQUIRED')

                        # Boundary drift (e.g. SendSIGKILL flips) is rejected.
                        drifted = 'yes' if profile['send_sigkill'] == 'no' else 'no'
                        def ctl_drifted(*command):
                            if command[0] == 'show':
                                return (f'User=dev\nGroup={profile["group"]}\nKillMode=process\n'
                                        f'SendSIGKILL={drifted}\nNoNewPrivileges=yes\n'
                                        'MainPID=0\nActiveState=inactive')
                        with patch.object(gate, 'ctl', ctl_drifted):
                            self.assertEqual(run(['validate', *args])[-1]['error'], 'WORKER_BOUNDARY_CHANGED')

    def test_missing_socket_cannot_use_other_channels(self):
        with patch.object(wr, 'SOCKET', '/nonexistent/user-worker.sock'), patch.object(wr.subprocess, 'run') as command:
            with wr.ExitStack() as stack, self.assertRaises(FileNotFoundError):
                wr.worker_gate(stack)
            command.assert_not_called()

    def test_installer_helpers_and_cli_preserve_mode(self):
        self.assertEqual(
            installer.detect_release_root(
                '/home/dev/.local/share/happy-automation/releases/minineo-auto-6330a945/packages/happy-cli',
                '/home/dev',
                'packages/happy-cli/bin/happy-control-worker.mjs',
            ),
            '/home/dev/.local/share/happy-automation/releases',
        )
        self.assertEqual(
            installer.parse_extra_lock('/run/user/1000/testloop-release-switch.lock:1000:create'),
            {'path': '/run/user/1000/testloop-release-switch.lock', 'expectedUid': 1000, 'create': True},
        )
        with self.assertRaisesRegex(RuntimeError, 'INVALID_EXTRA_LOCK'):
            installer.parse_extra_lock('relative/path:1000')

        cfg = make_cfg(Path('/etc/systemd/system/happy-automation-worker.service.d'),
                       Path('/var/lib/happy-automation-maintenance/.worker-release.lock'))
        cfg['socket'] = '/run/happy-worker-maintenance.sock'
        sock_unit = installer.render_socket_unit(cfg).decode()
        svc_unit = installer.render_service_unit(cfg).decode()
        self.assertIn('SocketUser=dev', sock_unit)
        self.assertIn('SocketMode=0600', sock_unit)
        self.assertIn('ReadWritePaths=/etc/systemd/system/happy-automation-worker.service.d', svc_unit)

        with tempfile.TemporaryDirectory() as tmp:
            wrapper = Path(tmp) / 'happy'
            wrapper.write_text('#!/usr/bin/env bash\n')
            self.assertEqual(installer.detect_global_cli_mode(wrapper, tmp), 'preserve')
            rel_dir = Path(tmp) / 'releases' / 'r1' / 'bin'
            rel_dir.mkdir(parents=True)
            entry = rel_dir / 'happy.mjs'
            entry.write_text('// cli\n')
            link = Path(tmp) / 'happy-link'
            link.symlink_to(entry)
            self.assertEqual(installer.detect_global_cli_mode(link, Path(tmp) / 'releases'), 'symlink')

            # Preserve mode verifies regular file and leaves wrapper untouched on replace.
            ctrl = wr.ReleaseController(tmp, env={'globalCli': wrapper, 'globalCliMode': 'preserve', 'uid': os.geteuid()})
            ctrl._verify_cli_link(entry)
            ctrl._replace_cli_link(entry, entry)
            self.assertFalse(wrapper.is_symlink())
            self.assertTrue(wrapper.is_file())


if __name__ == '__main__':
    unittest.main()
