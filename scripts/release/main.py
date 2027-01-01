import argparse
from contextlib import contextmanager
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parent))
import artifacts as a
from artifacts import ROOT, APP, HOME, RELAY, VERSION, RUNTIME, require, output, read, sha, one

TARGETS = ('web', '8989', 'windows', 'android', 'android-ota', 'ios-ota', 'ios', 'testflight')
FORK = 'git@github.com:prophetw/happy.git'
PEER = Path(os.environ.get('TESTLOOP_ROOT', HOME / 'code/testLoop')).resolve()
MIRROR = 'https://registry.npmmirror.com'


def git(*args, cwd=ROOT):
    return output('git', *args, cwd=cwd)


def environment(target, commit):
    env = {k: os.environ[k] for k in ('PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'JAVA_HOME',
           'ANDROID_HOME', 'HAPPY_ANDROID_SIGNING_ENV', 'DEVELOPER_DIR') if k in os.environ}
    env.update(CI='1', EXPO_NO_DOTENV='1', EXPO_NO_TELEMETRY='1', npm_config_registry=MIRROR,
               COREPACK_NPM_REGISTRY=MIRROR, HAPPY_RELEASE_SOURCE=commit, HAPPY_APP_VERSION=VERSION,
               HAPPY_BUILD_COMMIT_SHA=commit, HAPPY_BUILD_COMMIT_TIMESTAMP=git('show', '-s', '--format=%cI', commit),
               EXPO_PUBLIC_DISABLE_ANALYTICS='1', EXPO_PUBLIC_HAPPY_SERVER_URL=RELAY)
    if sys.platform == 'linux':
        env.update(LANG='C.UTF-8', LC_ALL='C.UTF-8')
    if target in ('web', 'windows', '8989'):
        env['APP_ENV'] = 'development' if target == '8989' else 'production'
        env['HAPPY_WEB_BASE_PATH'] = '/happy' if target == 'web' else ''
    else:
        platform = 'android' if target.startswith('android') else 'ios'
        profile = 'android-internal' if platform == 'android' else 'preview-store' if target == 'testflight' else 'preview'
        settings = read(APP / 'eas.json')['build'][profile]
        env.update(settings['env'])
        env['EXPO_PUBLIC_HAPPY_RELEASE'] = a.stamp(platform, commit)
    return env


def publishing():
    return sys.platform == 'linux' and re.search(r'/dot-publish-[0-9]+\.service$', Path('/proc/self/cgroup').read_text())


def snapshot():
    return publishing() and ROOT == HOME/'code/dot-release/happy'


def source(args, publish=False):
    commit = git('rev-parse', 'HEAD')
    branch = git('branch', '--show-current')
    on_main = branch == 'main' or (snapshot() and not branch and git('rev-parse', 'fork/main') == commit)
    require(on_main and not git('status', '--porcelain=v1', '-uall'),
            'Use a clean main clone, including untracked files')
    require(git('remote', 'get-url', 'fork') == FORK, 'Expected personal fork')
    if publish:
        git('fetch', '--quiet', 'fork', 'refs/heads/main:refs/remotes/fork/main')
        require(git('rev-parse', 'refs/remotes/fork/main') == commit, 'fork/main moved')
    env = environment(args.target, commit)
    require(output('node', '-v') == 'v22.22.0' and output('pnpm', '-v', env=env) == '10.11.0'
            and output('pnpm', 'config', 'get', 'registry', env=env).rstrip('/') == MIRROR, 'Node/pnpm/registry')
    require(not re.search(r'tarball: https?://(?![\w.-]*\.npmmirror\.com/)', (ROOT / 'pnpm-lock.yaml').read_text()),
            'Unexpected tarball registry')
    for f in re.findall(r"require\('(.+?)'\)", (ROOT / 'scripts/postinstall.cjs').read_text()):
        if f.startswith('.'):
            require((ROOT / 'scripts' / f).is_file(), f)
    if args.target in ('android', 'web'):
        for tool in ('apksigner', 'aapt2'):
            require(os.access(a.SDK / tool, os.X_OK), 'Missing ' + tool)
    if args.target == 'android':
        require(Path(env.get('HAPPY_ANDROID_SIGNING_ENV', HOME / '.local/share/happy-android-signing/signing.env')).is_file(),
                'Android signing environment missing')
        require(args.code and a.apk_link()['code'] < args.code <= 2100000000, 'Specify next --code above linked APK')
    if args.target == 'web':
        require(args.apk and args.apk.is_file() and sha(args.apk) == a.apk_link()['sha256'], 'Supply pinned --apk')
        if args.windows:
            a.verify_windows_downloads(args.windows)
    if args.target == 'windows':
        require(sys.platform == 'linux' and os.uname().machine == 'x86_64' and shutil.which('zip'), 'Linux x64 + zip')
        peer_commit = git('rev-parse', 'HEAD', cwd=PEER)
        if args.action == 'plan':
            plan = a.windows_rebuild_plan(commit, peer_commit, repo=ROOT, peer_repo=PEER)
            base = plan['baseline']['version'] if plan['baseline'] else 'none'
            cats = ','.join(plan['categories']) or 'none'
            print(
                f"windows rebuild: needed={str(plan['needed']).lower()} reason={plan['reason']} "
                f"baseline={base} categories={cats} happyChanged={len(plan['happyChanged'])} "
                f"peerChanged={len(plan['peerChanged'])} metadataPending={str(plan['metadataPending']).lower()}",
                flush=True,
            )
            samples = [f'happy:{p}' for p in plan['happyChanged'][:5]] + [f'testloop:{p}' for p in plan['peerChanged'][:5]]
            if samples:
                print('windows changed sample:', ' '.join(samples), flush=True)
    if args.action == 'remote' or args.target in ('ios', 'testflight') or (
            args.target.endswith('-ota') and args.action == 'publish'):
        require(output('eas', '--version').startswith('eas-cli/22.6.0 '), 'Use EAS CLI 22.6.0')
    if args.target in ('ios', 'testflight'):
        require(sys.platform == 'darwin' and shutil.which('codesign') and shutil.which('eas') and
                os.getenv('HAPPY_APPLE_TEAM_ID'), 'Need Mac, Xcode, EAS and personal HAPPY_APPLE_TEAM_ID')
    print('local inputs', args.target, commit, 'lock', sha(ROOT / 'pnpm-lock.yaml'), flush=True)
    return commit


def inventory(root, dev=False):
    files = []
    for dirpath, dirs, names in os.walk(root, onerror=lambda e: sys.exit(str(e))):
        directory = Path(dirpath)
        for name in dirs[:] + names:
            f = directory / name
            rel = f.relative_to(root).as_posix()
            if f.is_symlink():
                require(dev and f.resolve(strict=True).is_relative_to(root), 'External link ' + rel)
                files.append(dict(path=rel, link=os.readlink(f)))
            elif f.is_dir():
                if dev and rel in ('metro-8989', 'packages/happy-app/.expo'):
                    dirs.remove(name)
            else:
                require(f.is_file(), 'Not regular ' + rel)
                files.append(dict(path=rel, bytes=f.stat().st_size, sha256=sha(f)))
    require(files and root.is_dir() and not root.is_symlink(), 'Missing candidate')
    return sorted(files, key=lambda f: f['path'])


def artifact_matches(root, target, manifest):
    # Quick Web uses JS localeCompare. Only normalize order after verifying the sealed manifest bytes.
    files = read(manifest)
    if target == 'web':
        files.sort(key=lambda row: row['path'])
    return inventory(root, target == '8989') == files


def write(path, obj):
    with path.open('x') as f:
        json.dump(obj, f, indent=2)
        f.write('\n')


def inspect(target, root, meta):
    commit = meta['sourceSHA']
    if target == 'web':
        a.web(root, commit)
    elif target == 'windows':
        a.windows(root, commit, meta['testloop'])
    elif target == 'android':
        apk = one(root.glob('*.apk'))
        require(meta['code'] > a.apk_link()['code'], 'Stale version code')
        require((root / (apk.name + '.sha256')).read_text().strip() == sha(apk) + '  ' + apk.name, 'APK sidecar')
        a.apk(apk, commit, meta['code'])
    elif target.endswith('-ota'):
        a.ota(root, target.split('-')[0], commit)
    elif target == '8989':
        subprocess.run(['node', ROOT / 'patches/verify.cjs', 'app', root], check=True)
        require((root / 'source-sha').read_text().strip() == commit, '8989 source')
        subprocess.run(['sha256sum', '-c', '--quiet', 'fixed-entry.sha256'], cwd=root, check=True)
    else:
        a.ipa(one(root.glob('*.ipa')), commit, os.environ['HAPPY_APPLE_TEAM_ID'], target == 'testflight')


@contextmanager
def build_source(out=None, *, windows_test=False):
    if snapshot():
        yield ROOT
        return
    require(sys.platform != 'linux' or windows_test, 'WSL builds require the managed checkout')
    # Native Mac builds are outside the WSL release host.
    with TemporaryDirectory(prefix='happy-build-', dir=out.parent if out else None) as tmp:
        src = Path(tmp) / 'src'
        subprocess.run(['git', 'clone', '--quiet', '--single-branch', '--no-hardlinks', '-b', 'main', ROOT, src], check=True)
        yield src


def build(args, commit):
    import storage as st
    target, out = args.target, args.out
    out.mkdir(mode=0o700)
    st.record_build_status(out, target=target, request=args.request, sourceSHA=commit,
                           state='building', pid=os.getpid(), startedAt=st.time.time())
    root = out / 'artifact'
    env = environment(target, commit)
    meta = dict(target=target, sourceSHA=commit, lock=sha(ROOT / 'pnpm-lock.yaml'), node='22.22.0', pnpm='10.11.0')
    try:
        windows_test = target == 'windows' and args.action == 'test-package'
        with build_source(out, windows_test=windows_test) as src:
            app = src / 'packages/happy-app'
            require(git('rev-parse', 'HEAD', cwd=src) == commit, 'Source changed')
            def run(*cmd, cwd=src):
                subprocess.run(cmd, cwd=cwd, env=env, check=True)
            run('bash', 'scripts/release/prepare.sh', target, 'prepared' if snapshot() else 'install')
            require(not git('status', '--porcelain=v1', '-uall', cwd=src), 'Preparation changed checkout')
            if target == '8989':
                import preview
                preview.prepare(src, root, commit, env)
            elif target == 'windows':
                meta['buildNumber'] = int(git('rev-list', '--count', commit, cwd=src))
                meta['testloop'] = git('rev-parse', 'HEAD', cwd=PEER)
                env['TESTLOOP_ROOT'] = str(PEER)
                run('bash', 'deploy/win-client-worker/build-win-package.sh', '--output-dir', root)
                import windows_update
                windows_update.create(root, '0.5.0-win-native+' + commit[:12], meta['buildNumber'], windows_test)
            elif target == 'web':
                run('pnpm', 'exec', 'expo', 'export', '--platform', 'web', '--max-workers', '4', '--output-dir', root, cwd=app)
                html = (root / 'index.html').read_bytes()
                require(html.count(b'<head>') == 1 and b'window.__HAPPY_CONFIG__' not in html, 'Web head')
                config = json.dumps(dict(serverUrl=RELAY), separators=(',', ':')).encode()
                html = html.replace(b'<head>', b'<head><script>window.__HAPPY_CONFIG__=' + config + b';</script>')
                (root / 'index.html').write_bytes(html)
                (root / 'index.html.gz').write_bytes(gzip.compress(html, mtime=0))
                file = root / a.apk_link()['url'].split('/happy/')[1]
                file.parent.mkdir(exist_ok=True)
                shutil.copyfile(args.apk, file)
                if args.windows:
                    directory = root / 'assets/windows'
                    directory.mkdir()
                    for name in a.windows_downloads():
                        shutil.copyfile(args.windows / name, directory / name)
                    (directory / 'release.json').write_bytes(a.windows_release_manifest_bytes())
            else:
                platform = 'android' if target.startswith('android') else 'ios'
                c = json.loads(output('pnpm', 'exec', 'expo', 'config', '--json', cwd=app, env=env))
                a.config(c, platform, commit)
                if target == 'android':
                    meta['code'] = args.code
                    env.update(HAPPY_ANDROID_OUTPUT_DIR=str(root), EXPO_ANDROID_VERSION_CODE=str(args.code))
                    run('bash', 'packages/happy-app/scripts/build-android-internal.sh')
                elif target.endswith('-ota'):
                    run('pnpm', 'exec', 'expo', 'export', '--platform', platform, '--max-workers', '4', '--output-dir', root, cwd=app)
                else:
                    import mobile
                    mobile.native(app, target, env, root, commit)
            if target != '8989':
                run('node', 'patches/verify.cjs', 'all')
                require(not git('status', '--porcelain=v1', '-uall', cwd=src), 'Build changed source')
        inspect(target, root, meta)
        meta['artifactIdentity'] = [root.stat().st_dev, root.stat().st_ino]
        write(out / 'manifest.json', inventory(root, target == '8989'))
        (out / 'source-sha').write_text(commit + '\n')
        meta['manifestSHA256'] = sha(out / 'manifest.json')
        # A local Windows test package cannot be promoted as a sealed release.
        receipt = out / ('test-package.json' if windows_test else 'release.json')
        write(receipt, meta)
        seal_val = sha(receipt)
        st.record_build_status(out, state='built', finishedAt=st.time.time(), seal=seal_val)
        print('seal', seal_val, flush=True)
    except BaseException as exc:
        try:
            st.record_build_status(out, state='failed', failedAt=st.time.time(), error=str(exc)[:400])
        except Exception:
            pass
        raise


def verify(target, out, seal, commit, installed=None):
    require(not out.is_symlink() and all((out / n).is_file() and not (out / n).is_symlink()
            for n in ('release.json', 'source-sha', 'manifest.json')), 'Invalid release paths')
    require(sha(out / 'release.json') == seal, 'Expected independent --seal from build')
    meta = read(out / 'release.json')
    lock = sha(ROOT / 'pnpm-lock.yaml')
    if snapshot() and re.fullmatch('[0-9a-f]{40}', commit):
        lock = a.digest(subprocess.check_output(['git', 'show', commit + ':pnpm-lock.yaml'], cwd=ROOT))
    require(meta['target'] == target and meta['sourceSHA'] == commit == (out / 'source-sha').read_text().strip()
            and meta['lock'] == lock and meta['manifestSHA256'] == sha(out / 'manifest.json'),
            'Release pins changed')
    root = installed or out / 'artifact'
    if installed and target == 'web':
        import retention
        retention.web_files(root, read(out / 'manifest.json'))
        a.web(root, commit, live=True)
    else:
        require(artifact_matches(root, target, out / 'manifest.json'), 'Artifact tree changed')
        inspect(target, root, meta)
    print('verified', target, commit, meta['manifestSHA256'], flush=True)
    return meta


def main():
    p = argparse.ArgumentParser(description='Happy personal releases. See docs/release.md.')
    p.add_argument('target', choices=TARGETS + ('disk', 'e2e', 'containers', 'web-assets', 'maintain'))
    p.add_argument('action', nargs='?', default='plan',
                   choices=['plan', 'apply', 'build', 'test-package', 'check', 'rehearse', 'remote', 'publish', 'rollback', 'live', 'accept', 'gc', 'gc-copies', 'start', 'finish'])
    p.add_argument('--apply', metavar='PLAN_SHA256')
    for name in ['out', 'apk', 'windows', 'evidence']:
        p.add_argument('--' + name, type=lambda s: Path(os.path.abspath(s)))
    p.add_argument('--code', type=int)
    for name in ['seal', 'request', 'confirm', 'baseline']:
        p.add_argument('--' + name)
    args = p.parse_args()
    if (sys.platform == 'linux' and not publishing() and args.target in TARGETS
            and args.action in ('build', 'publish', 'rollback', 'accept', 'rehearse', 'check', 'live', 'remote', 'plan')):
        # Resolve relative arguments before transferring to the clean checkout.
        argv = [args.target, args.action]
        for key, value in vars(args).items():
            if key not in ('target', 'action') and value is not None:
                argv.extend(['--' + key, str(value)])
        queue = HOME / 'code/testLoop/scripts/dot-publish.py'
        os.execv(sys.executable, [sys.executable, '-IB', str(queue), 'client', *argv])
    os.chdir(ROOT)
    os.umask(0o077)
    import retention
    import storage as st
    target = args.target
    if args.action == 'test-package':
        require(target == 'windows' and args.request and args.out and not args.apply
                and not args.out.resolve().is_relative_to(ROOT), 'Windows tests need --request and a new external --out')
        build(args, source(args))
        return
    if target == 'disk':
        require(args.action == 'plan' and not args.apply, 'disk is read only')
        st.disk()
        return
    if target == 'maintain':
        require(args.action in ('plan', 'apply') and not args.apply, 'maintain [plan|apply]')
        result = retention.maintain(apply=args.action == 'apply')
        st.emit(maintain=result)
        return
    if args.action in ('start', 'finish'):
        require(target == args.confirm == 'e2e' and args.out and not args.apply, 'e2e start|finish --confirm e2e --out PATH')
        (st.start_test if args.action == 'start' else st.finish)(args.out)
        return
    if args.request:
        managed = retention.directory(target, args.request)
        if not args.out:
            args.out = managed
    if args.action == 'gc-copies':
        require(target == '8989' and args.request, '8989 gc-copies requires --request')
        retention.collect_8989_copies(args.request, args.apply)
        return
    if args.action == 'gc':
        if target == 'containers':
            st.containers(args.apply)
        elif target == 'e2e':
            st.collect(st.tests, args.apply)
        elif target == 'web-assets':
            with retention.locks('web'):
                st.collect(retention.assets, args.apply)
        else:
            require(target in TARGETS and args.request, 'Specify current --request')
            lock = st.STATE / target / 'release.lock'
            if lock.exists():
                with st.locked([lock]):
                    retention.collect(args)
            else:
                st.emit(estimatedBytes=0, retained='没有受管发布锁，保留历史版本')
        return
    require(target in TARGETS and not args.apply, 'Use gc for maintenance')
    if args.action in ('publish', 'rollback', 'accept') or (args.request and args.action == 'build'):
        require(args.request, 'Supply --request')
        base = st.STATE / target
        base.mkdir(parents=True, exist_ok=True, mode=0o700)
        st.private(base)
        try:
            with st.locked([base / 'release.lock'], create=True):
                if args.action == 'build' and args.out == managed:
                    managed.parent.mkdir(mode=0o700, exist_ok=True)
                    st.private(managed.parent)
                with st.report(args):
                    run(args)
        finally:
            if args.action in ('publish','accept','rollback') and st.TESTLOOP.is_dir() and args.out == managed:
                try:
                    st.identity(st.TESTLOOP)
                    st.replace_json(st.TESTLOOP/'.published', dict(target=target, request=args.request))
                except Exception as exc:
                    st.emit(maintenanceDeferred=str(exc))
    else:
        run(args)


def run(args):
    import retention
    import storage as st
    if args.action in ('plan', 'build'):
        commit = source(args, publish=args.action == 'build' and args.target in ('ios', 'testflight'))
        if args.action == 'build':
            require(args.out and not args.out.resolve().is_relative_to(ROOT), 'Use a new external --out directory')
            build(args, commit)
        return
    commit = git('rev-parse', 'HEAD')
    if snapshot() and args.action in ('rollback', 'accept', 'live', 'check') and args.out and args.seal:
        # A later unrelated commit must not strand the original sealed request.
        require(sha(args.out / 'release.json') == args.seal, 'Original seal required')
        original = read(args.out / 'release.json')['sourceSHA']
        require(re.fullmatch('[0-9a-f]{40}', original), 'Invalid original commit')
        git('merge-base', '--is-ancestor', original, commit)
        commit = original
    if args.action == 'remote':
        source(args)
        import mobile
        mobile.remote(args.target, commit, environment(args.target, commit))
        return
    require(args.out and args.seal, 'Supply --out and --seal')
    if args.action in ('publish', 'rollback', 'accept'):
        require(args.confirm == args.target and args.request and re.fullmatch('[a-zA-Z0-9_-]{6,80}', args.request),
                'Need --confirm TARGET and unique --request ID')
        require(not git('status', '--porcelain=v1', '-uall'), 'Need clean release checkout')
        if args.action == 'publish':
            # Check inputs from the candidate, not a potentially different original APK.
            if args.target == 'web':
                args.apk = args.out / 'artifact' / a.apk_link()['url'].split('/happy/')[1]
            if args.target == 'android':
                args.code = read(args.out / 'release.json')['code']
            require(source(args, publish=True) == commit, 'Source moved')
    managed = args.request and args.out == retention.directory(args.target, args.request)
    installed = None
    if (managed and args.target == '8989' and args.action in ('check', 'publish')
            and not os.path.lexists(args.out/'artifact') and not os.path.lexists(args.out/'published.json')):
        import preview
        require(sha(args.out/'release.json') == args.seal, 'Expected original seal')
        candidate = read(args.out/'release.json')
        require(candidate['sourceSHA'] == commit, '8989 source changed')
        installed = preview.interrupted_stage(args.out, candidate, retention.receipt('8989', args.request))
    elif managed and args.action in ('live', 'rollback', 'accept', 'check') and not (args.out / 'artifact').exists():
        pub = read(args.out / 'published.json')
        require(pub['request'] == args.request and pub['target'] == args.target and pub['seal'] == args.seal
                and pub['sourceSHA'] == commit and sha(retention.receipt(args.target, args.request)) == pub['receipt'],
                'Installed copy no longer matches published receipt')
        installed = retention.deployed(args.target, args.request, commit)
        args.installed = installed
    meta = verify(args.target, args.out, args.seal, commit, installed)
    if args.action == 'check':
        return
    import publish
    env = environment(args.target, commit)
    if args.action == 'accept':
        require(managed and args.evidence, 'Managed request and acceptance evidence required')
        from copy import copy
        live = copy(args)
        live.action = 'live'
        live.accepting = True
        publish.dispatch(live, meta, env)
        args.remote = getattr(live, 'remote', None)
        retention.confirm(args)
        st.emit(accepted=args.request)
        try:
            args.removed = getattr(args, 'removed', 0) + retention.collect(args, automatic=True)
            args.reason = '保留恢复点、交付和证据'
        except Exception as e:
            args.reason = '已验收，回收未完成 ' + str(e)
            st.emit(cleanupSkipped=args.reason)
        return
    publish.dispatch(args, meta, env)
    if args.action == 'publish':
        st.emit(published=args.request)
        retention.published(args, meta)
    elif args.action == 'rollback':
        args.reason = '已回退，保留原始回执和材料'


if __name__ == '__main__':
    main()
