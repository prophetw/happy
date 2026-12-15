import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class BuildLifecycle(unittest.TestCase):
    def test_exit_interrupt_lock_and_shared_inode(self):
        with tempfile.TemporaryDirectory() as home:
            env = dict(os.environ, HOME=home, TOOL=str(Path(__file__).with_name('stage-lifecycle.py').resolve()))
            root = Path(home) / '.local/state/happy-dot-builds'
            original = Path(home) / 'shared'
            original.write_bytes(bytes(1048576))
            def run(cmd):
                return subprocess.check_output(['bash', '-ec', cmd], env=env, text=True)
            sweep = 'python3 -I -B "$TOOL" sweep'
            run(sweep)
            for finish in [True, True, False]:
                data = run('''
                    exec 9<>"$HOME/.local/state/happy-dot-builds/1.lock"
                    flock -n 9
                    stage=$(python3 -I -B "$TOOL" start 1)
                    ln "$HOME/shared" "$stage/shared"
                    ln -s "$HOME/shared" "$stage/link"
                    dd if=/dev/zero of="$stage/build" bs=65536 count=1 status=none
                    python3 -I -B "$TOOL" sweep
                    test -e "$stage/build"
                ''' + ('python3 -I -B "$TOOL" finish 1' if finish else ''))
                if not finish:
                    data = run(sweep)
                row = json.loads(data)
                self.assertGreaterEqual(row['releasedBytes'], 65536)
                self.assertLess(row['releasedBytes'], 1048576)
                self.assertEqual(run(sweep), '')
                self.assertEqual(original.stat().st_nlink, 1)
                self.assertFalse((root / row['stage']).exists())


if __name__ == '__main__':
    unittest.main()
