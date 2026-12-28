"""Personal Expo project only. Never export again during OTA promotion."""
from contextlib import ExitStack
import json
import os
import shutil
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import artifacts as a
from artifacts import PROJECT, RUNTIME, require, output, one, read


def eas(app, env, *cmd):
    return output('eas', *cmd, cwd=app, env=env)


def query(app, env, *cmd):
    return json.loads(eas(app, env, *cmd, '--json'))  # update:view only accepts --json


def latest(app, env, platform, branch):
    page = query(app, env, 'update:list', '--branch', branch, '--platform', platform, '--limit', '1')
    group = one(page['currentPage'])['group']
    return group_info(app, env, platform, branch, group)


def group_info(app, env, platform, branch, group):
    item = one(x for x in query(app, env, 'update:view', group) if x['platform'] == platform)
    require(item['branch'] == branch and item['group'] == group and item['runtimeVersion'] == RUNTIME
            and not item['isRollBackToEmbedded'], 'Unexpected EAS baseline')
    print('EAS', branch, platform, group, item['id'], item['gitCommitHash'], item['runtimeVersion'], flush=True)
    return {k: item[k] for k in ('group', 'id', 'gitCommitHash')}


def identity(app, env, platform, commit):
    c = json.loads(output('pnpm', 'exec', 'expo', 'config', '--json', cwd=app, env=env))
    a.config(c, platform, commit)
    info = eas(app, env, 'project:info')
    require('@prophetwayen/happy' in info and PROJECT in info, 'Wrong EAS project')
    for channel, branch in [('preview', 'preview-prophet'), ('production', 'preview'),
                            ('android-internal', 'android-internal')]:
        view = query(app, env, 'channel:view', channel)['currentPage']
        mapped = one(view['updateBranches'])
        logic = one(json.loads(view['branchMapping'])['data'])
        require(view['name'] == channel and not view['isPaused'] and mapped['name'] == branch
                and logic == dict(branchId=mapped['id'], branchMappingLogic='true'), 'Channel changed ' + channel)
        print(channel, '->', branch, flush=True)


def remote(target, commit, env, args=None, receipt=None, write=None, verify=None):
    require(target in ('android-ota', 'ios-ota', 'ios', 'testflight'), 'Use remote for Expo targets')
    platform = 'android' if target == 'android-ota' else 'ios'
    branch = 'android-internal' if platform == 'android' else 'preview-prophet'
    from main import build_source, snapshot as managed_source
    with ExitStack() as stack:
        src = stack.enter_context(build_source())
        head = output('git', 'rev-parse', 'HEAD', cwd=src)
        if args and args.action in ('live', 'rollback') and managed_source():
            # The original seal and remote group are verified independently.
            subprocess.run(['git', 'merge-base', '--is-ancestor', commit, head], cwd=src, check=True)
        else:
            require(head == commit, 'Source changed')
        subprocess.run(['bash', 'scripts/release/prepare.sh', target, 'prepared' if managed_source() else 'install'],
                       cwd=src, env=env, check=True)
        app = src / 'packages/happy-app'
        if 'EXPO_TOKEN' in os.environ:
            env['EXPO_TOKEN'] = os.environ['EXPO_TOKEN']
        identity(app, env, platform, commit)
        before = latest(app, env, platform, branch)
        import retention
        if args and args.action == 'live':
            saved = read(receipt)
            require(args.seal == saved['seal'] and retention.matches(receipt, saved, before), 'EAS group changed')
            if getattr(args, 'accepting', False):
                args.remote = [before]
                for _ in range(2):
                    prev = saved['before']
                    require(group_info(app, env, platform, branch, prev['group']) == prev, 'Missing OTA recovery')
                    args.remote.append(prev)
                    candidates = [read(p) for p in receipt.parent.glob('*.json')
                                  if not p.name.endswith('.rollback.json') and read(p)['after'] == prev]
                    if not candidates:
                        break
                    saved = one(candidates)
            return
        if args and args.action == 'rollback':
            saved = read(receipt)
            require(saved['seal'] == args.seal and retention.matches(receipt, saved, before), 'Later OTA or wrong request')
            previous = saved['before']
            require(group_info(app, env, platform, branch, previous['group']) == previous, 'Wrong prior OTA')
            cmd = ['update:republish', '--group', previous['group'], '--destination-branch', branch]
        else:
            old = before['gitCommitHash']
            subprocess.run(['git', 'merge-base', '--is-ancestor', old, commit], cwd=src, check=True)
            print('Review native compatibility before OTA', flush=True)
            subprocess.run(['git', 'diff', '--stat', old, commit, '--', 'packages/happy-app/plugins',
                            'packages/happy-app/app.config.js', 'packages/happy-app/package.json', 'patches',
                            'pnpm-lock.yaml', 'packages/happy-app/modules'], cwd=src, check=True)
            if not args:
                return
            require(args.baseline == before['group'] and not receipt.exists(), 'Stale baseline or duplicate request')
            evidence = read(args.evidence)
            require(evidence['seal'] == args.seal and evidence['baseline'] == args.baseline and
                    evidence['nativeCompatible'] is True and evidence['runtime'] == RUNTIME, 'Need reviewed native compatibility')
            # The EAS client reopens files during upload. Give it a private verified snapshot.
            snapshot = Path(stack.enter_context(TemporaryDirectory())) / 'candidate'
            shutil.copytree(args.out, snapshot, symlinks=True)
            verify(target, snapshot, args.seal, commit)
            cmd = ['update', '--branch', branch, '--environment', 'preview', '--skip-bundler',
                   '--input-dir', snapshot / 'artifact']
        require(not output('git', 'status', '--porcelain=v1', '-uall', cwd=src), 'Dirty OTA source')
        verify(target, args.out, args.seal, commit)
        pending = receipt.with_suffix('.' + args.action + '.pending')
        write(pending, dict(before=before, seal=args.seal))
        result = query(app, env, *cmd, '--platform', platform, '--message', f'{args.action} {args.request} ({commit[:12]})')
        after = latest(app, env, platform, branch)
        require(after['group'] != before['group'] and after['group'] == one(result)['group']
                and after['gitCommitHash'] == (commit if args.action == 'publish' else previous['gitCommitHash']),
                'EAS readback mismatch, inspect pending receipt')
        write(receipt if args.action == 'publish' else receipt.with_suffix('.rollback.json'),
              dict(seal=args.seal, before=before, after=after,
                   **({'receipt': a.sha(receipt)} if args.action == 'rollback' else {})))


def native(app, target, env, root, commit):
    profile = 'preview-store' if target == 'testflight' else 'preview'
    settings = read(app / 'eas.json')['build'][profile]
    require(settings['environment'] == settings['channel'] == 'preview' and
            settings['distribution'] == ('store' if target == 'testflight' else 'internal'), 'EAS profile')
    if 'EXPO_TOKEN' in os.environ:
        env['EXPO_TOKEN'] = os.environ['EXPO_TOKEN']
    identity(app, env, 'ios', commit)
    old = latest(app, env, 'ios', 'preview-prophet')
    subprocess.run(['git', 'merge-base', '--is-ancestor', old['gitCommitHash'], commit], cwd=app, check=True)
    root.mkdir()
    subprocess.run(['eas', 'build', '--local', '--platform', 'ios', '--profile', profile, '--non-interactive',
                    '--output', root / 'happy.ipa'], check=True, cwd=app, env=env)
