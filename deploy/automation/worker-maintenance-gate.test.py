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


class GateTest(unittest.TestCase):
    def test_template_and_scope(self):
        name = '~000034-next.conf'
        for release in ('../outside', 'x\nUser=root', 'x%u', 'x;id', '/bin/sh', 'a b', 'x$USER'):
            with self.assertRaisesRegex(RuntimeError, 'INVALID_RELEASE'):
                gate.render(name, release, 'a' * 40)
        for path in ('../' + name, 'worker.service', '~000034-x.conf\n'):
            with self.assertRaisesRegex(RuntimeError, 'INVALID_RELEASE'):
                gate.render(path, 'next', 'a' * 40)
        self.assertNotIn(b'User=', gate.render(name, 'next', 'a' * 40))
        self.assertRaises(RuntimeError, gate.render, name, 'next', 'b' * 39)

    def test_socket_protocol_locks_restart_and_rollback(self):
        peer, client = socket.socketpair()
        with tempfile.TemporaryDirectory() as tmp, peer, client:
            directory = Path(tmp)
            previous = directory / '~000033-before.conf'
            previous.write_text('prior')
            lock = directory / 'lock'
            lock.touch()
            # System file ownership is simulated, while locking, fsync and replacement are real.
            orig_stat = Path.stat
            def owned(p, *a, **kw):
                fields = list(orig_stat(p, *a, **kw))
                fields[4] = 0
                return os.stat_result(fields)
            candidate = directory / '~000034-next.conf'
            args = [candidate.name, 'next', 'a' * 40]
            args.append(hashlib.sha256(gate.render(*args)).hexdigest())
            calls = []
            def ctl(*command):
                calls.append(command)
                if command[0] == 'show':
                    return ('User=dev\nGroup=dev\nKillMode=process\nSendSIGKILL=no\nNoNewPrivileges=yes\n'
                            'MainPID=0\nActiveState=inactive')
            def run(*requests):
                lines = io.BytesIO(b''.join(json.dumps(r).encode() + b'\n' for r in requests))
                result = []
                gate.serve(peer, lines, result.append)
                return result
            original_read = Path.read_text
            def cgroup(p):
                if str(p) == f'/proc/{os.getpid()}/cgroup':
                    return '0::/user.slice/user-1000.slice/user@1000.service/app.slice/happy-automation-maintenance-next.service'
                return original_read(p)
            with patch.object(gate, 'DIRECTORY', directory), patch.object(gate, 'LOCK', lock), \
                 patch.object(gate, 'ctl', ctl), patch.object(Path, 'stat', owned), \
                 patch.object(Path, 'read_text', cgroup), patch.object(gate.os, 'fstat', lambda fd: owned(lock)):
                with lock.open('rb') as fd:
                    fcntl.flock(fd, fcntl.LOCK_EX)
                    self.assertEqual(run(), [{'error': 'RELEASE_LOCK_BUSY'}])
                self.assertEqual(run(['stop', '1', 'wrong'])[-1]['error'], 'WORKER_CHANGED')
                self.assertEqual(run(['start'])[-1]['error'], 'STOP_REQUIRED')
                self.assertEqual(run(['validate', *args[:3], 'bad'])[-1]['error'], 'DROPIN_TEMPLATE_MISMATCH')
                stop = ['stop', '0', '']
                self.assertTrue(all(x is True for x in run(['validate', *args], stop, ['install', *args, {}],
                                                            ['reload'], ['start'])[1:]))
                # Reopen after a fresh connection. Never replace an unknown inode.
                self.assertEqual(run(['hashes'])[-1][str(candidate)], args[3])
                self.assertEqual(run(stop, ['remove', *args, {}])[-1]['error'], 'DROPIN_OWNERSHIP_CHANGED')
                info = candidate.stat()
                identity = dict(dev=info.st_dev, ino=info.st_ino)
                self.assertEqual(run(stop, ['remove', *args, identity], ['reload'], ['start'])[-3:], [True]*3)
                self.assertEqual(previous.read_text(), 'prior')
                self.assertFalse(candidate.exists())
                self.assertEqual(calls.count(('start', gate.UNIT)), 2)

    def test_missing_socket_cannot_use_other_channels(self):
        with patch.object(wr, 'SOCKET', '/nonexistent/user-worker.sock'), patch.object(wr.subprocess, 'run') as command:
            with wr.ExitStack() as stack, self.assertRaises(FileNotFoundError):
                wr.worker_gate(stack)
            command.assert_not_called()


if __name__ == '__main__':
    unittest.main()
