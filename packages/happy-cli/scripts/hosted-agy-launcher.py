#!/usr/bin/python3
"""Launch one Hosted Dot's native ACP server in its private profile."""
import argparse
import json
import os
import pwd
import shutil
from pathlib import Path


def resolve_hosted_binary(configured: object, home_dir: Path) -> Path | None:
    if configured is None or configured == '' or configured == 'auto':
        candidates: list[Path] = [
            home_dir / '.local/bin/agy',
            Path('/usr/local/bin/agy'),
        ]
        found = shutil.which('agy')
        if found:
            candidates.append(Path(found))
        for candidate in candidates:
            if not candidate.is_absolute():
                continue
            try:
                resolved = candidate.resolve(strict=True)
            except OSError:
                continue
            if resolved.is_file() and os.access(resolved, os.X_OK):
                return resolved
        return None
    if not isinstance(configured, str):
        return None
    candidate = Path(configured)
    if not candidate.is_absolute():
        return None
    try:
        resolved = candidate.resolve(strict=True)
    except OSError:
        return None
    if not resolved.is_file() or not os.access(resolved, os.X_OK):
        return None
    return resolved


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--profile', required=True, type=Path)
    args = parser.parse_args()
    profile = args.profile
    if not profile.is_absolute() or profile != profile.resolve() or profile.name != 'hosted-profile':
        parser.error('invalid hosted profile')
    os.umask(0o077)
    config_path = Path(__file__).resolve().with_name('hosted-agy-launcher.json')
    if not config_path.is_file():
        parser.error('missing or invalid hosted configuration')
    config = json.loads(config_path.read_text())
    if not isinstance(config, dict) or not isinstance(config.get('oauthFile'), str) or not config['oauthFile']:
        parser.error('missing or invalid hosted configuration')
    home_dir = Path(pwd.getpwuid(os.getuid()).pw_dir)
    binary = resolve_hosted_binary(config.get('binary'), home_dir)
    oauth = Path(config['oauthFile'])
    if binary is None:
        parser.error('missing or invalid hosted configuration')
    for path in (oauth, profile / 'role.md', profile / 'policy.json'):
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


if __name__ == '__main__':
    main()
