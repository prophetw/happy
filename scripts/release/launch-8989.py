"""Launch the fixed Metro release. A supplied port is for isolated qualification only."""
import json
import os
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
app = root / 'packages/happy-app'
node = (root / 'node-path').read_text().strip()
test = len(sys.argv) > 1
port = sys.argv[1] if test else '8989'
if test and (int(port) < 1024 or int(port) == 8989):
    raise ValueError('Unexpected test port')
relay = ('http://127.0.0.1:19890' if test else
         json.loads(Path('/etc/happy-control/worker.json').read_text())['relayURL'])
cache = root / 'metro-8989'
cache.mkdir(mode=0o700, exist_ok=True)
env = dict(HOME=str(Path.home()), PATH=str(Path(node).parent) + ':/usr/bin:/bin',
           PWD=str(app), TMPDIR=str(cache), CI='1', BROWSER='none',
           EXPO_NO_DOTENV='1', EXPO_NO_TELEMETRY='1', EXPO_PUBLIC_HAPPY_SERVER_URL=relay,
           HAPPY_WORKSPACE_OWNER_URL=relay + '/' if test else 'http://127.0.0.1:18989/',
           HAPPY_BUILD_COMMIT_SHA=(root / 'source-sha').read_text().strip(),
           HAPPY_BUILD_COMMIT_TIMESTAMP=(root / 'build-time').read_text().strip())
os.chdir(app)
os.execve(node, [node, str(root / 'node_modules/expo/bin/cli'), 'start', '--web', '--port',
                 port, '--max-workers', '4'] + (['--localhost'] if test else []), env)
