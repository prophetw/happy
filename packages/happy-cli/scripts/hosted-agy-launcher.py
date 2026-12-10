#!/usr/bin/python3
"""Launch one Hosted Dot's native ACP server in its private profile."""
import argparse
import json
import os
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--profile', required=True, type=Path)
args = parser.parse_args()
profile = args.profile
if not profile.is_absolute() or profile != profile.resolve() or profile.name != 'hosted-profile':
    parser.error('invalid hosted profile')
os.umask(0o077)
config = json.loads(Path(__file__).resolve().with_name('hosted-agy-launcher.json').read_text())
binary, oauth = (Path(config[key]) for key in ('binary', 'oauthFile'))
for path in (binary, oauth, profile / 'role.md', profile / 'policy.json'):
    if not path.is_absolute() or path != path.resolve() or not path.is_file():
        parser.error('missing or invalid hosted configuration')
home = profile / 'home'
native = home / '.gemini/antigravity-cli'
native.mkdir(mode=0o700, parents=True, exist_ok=True)
for destination in ('settings.json', 'antigravity-oauth-token'):
    target = native / destination
    if target.resolve() != target:
        parser.error('invalid isolated credential or settings destination')
    target.touch(mode=0o600, exist_ok=True)
command = ['/usr/bin/bwrap', '--unshare-user', '--unshare-ipc', '--unshare-pid', '--unshare-uts',
           '--die-with-parent', '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib',
           '--ro-bind', '/lib64', '/lib64', '--symlink', 'usr/bin', '/bin', '--proc', '/proc',
           '--dev', '/dev', '--tmpfs', '/tmp', '--bind', str(home), '/private',
           '--dir', '/project/.agents/agents', '--ro-bind', str(profile / 'role.md'), '/project/.agents/agents/happy-hosted-dot.md',
           '--ro-bind', str(profile / 'policy.json'), '/private/.gemini/antigravity-cli/settings.json',
           '--ro-bind', str(oauth), '/private/.gemini/antigravity-cli/antigravity-oauth-token',
           '--ro-bind', str(binary), '/agy', '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
           '--ro-bind', '/etc/ssl/certs', '/etc/ssl/certs', '--clearenv', '--setenv', 'HOME', '/private',
           '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8', '--chdir', '/project',
           '/agy', 'acp', '--disable-telemetry', '--agent', 'happy-hosted-dot']
os.execv(command[0], command)
