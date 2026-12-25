"""Promotion of sealed bytes. No platform builder is called from a publish operation."""
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from artifacts import (
    HOME,
    LEGACY_APK,
    digest,
    entry,
    output,
    read,
    require,
    sha,
    apk_link,
    verify_windows_downloads,
    verify_windows_release_manifest,
)
from main import PEER, verify, write, inventory

STATE = HOME / '.local/state/happy-release'
DOWNLOADS = HOME / '.local/share/happy-releases'
GATEWAYS = ['http://127.0.0.1:18194/happy/', 'https://szsp.suitbim.com.cn:7100/happy/',
            'https://desktop-8ut4p0p.taild92624.ts.net/happy/']


def switch_files(base, action, target, out, seal, commit, request):
    """Private download handoff, not a change to any phone, service or store."""
    base.mkdir(parents=True, exist_ok=True)
    current = base / 'current'
    new = base / request
    with (base / '.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(current.is_symlink() or not current.exists(), 'Unexpected handoff directory')
        if action == 'publish':
            previous = None
            if current.is_symlink():
                last = current.resolve(strict=True)
                require(last.parent == base and not last.is_symlink(), 'Unexpected prior path')
                if target == 'android' and (last / 'release.json').exists():
                    prior = read(last / 'release.json')
                    require(read(out / 'release.json')['code'] > prior['code'], 'Version code must increase')
                # Old releases use their own version of the verifier. Bind all bytes for recovery.
                previous = dict(name=last.name, files=inventory(last))
            new.mkdir()
            for name in ('release.json', 'manifest.json', 'source-sha'):
                shutil.copyfile(out / name, new / name)
            shutil.copytree(out / 'artifact', new / 'artifact', symlinks=True)
            verify(target, new, seal, commit)
            write(new / 'handoff.json', dict(previous=previous, seal=seal))
            dest = request
        else:
            require(current.is_symlink() and current.resolve(strict=True) == new, 'Later handoff active')
            verify(target, new, seal, commit)
            if action == 'live':
                print(current / 'artifact')
                return
            previous = read(new / 'handoff.json')['previous']
            if previous is None:
                current.unlink()
                return
            dest = previous['name']
            require(Path(dest).name == dest and dest not in ('.', '..') and
                    inventory(base / dest) == previous['files'], 'Recovery bytes changed')
        temp = base / ('.next-' + request)
        temp.symlink_to(dest)
        temp.replace(current)
        require(current.resolve(strict=True) == base / dest, 'Handoff failed')
        print(current / 'artifact', '->', dest)


def rehearsal(args, commit):
    with TemporaryDirectory(prefix='happy-rehearse-') as tmp:
        base = Path(tmp).resolve()
        if args.target == "web":
            subprocess.run(["node", Path(__file__).with_name("rehearse-web.mjs"), PEER, args.out, base], check=True)
            return
        current = base / 'current'
        (base / 'prior').mkdir()
        (base / 'prior/recover').write_text('prior')
        current.symlink_to('prior')
        for action in ('publish', 'live', 'rollback'):
            switch_files(base, action, args.target, args.out, args.seal, commit, 'candidate')
        require(current.readlink() == Path('prior') and (current / 'recover').read_text() == 'prior', 'Recovery failed')
        print('Temporary file promotion and rollback verified')


def web_readback(commit, expected_index, root=None):
    for url in GATEWAYS:
        def fetch(path):
            with urlopen(url + path, timeout=120) as r:
                require(r.status == 200 and r.url == url + path, 'Gateway redirected')
                body = r.read()
                if root:
                    require(digest(body) == sha(root / (path or 'index.html')), 'Gateway mismatch ' + path)
                return body
        html = fetch('')
        require(digest(html) == expected_index, 'Gateway homepage mismatch ' + url)
        entry(html, fetch, commit, '/happy/')
        if root and (root / 'assets/windows/release.json').is_file():
            fetch('assets/windows/release.json')
        if root and url.startswith('https:'):
            fetch(apk_link()['url'].split('/happy/')[1])
        print('verified', url, expected_index)


def web(args, meta):
    request = args.request
    commit = meta['sourceSHA']
    root = getattr(args, 'installed', args.out / 'artifact')
    if args.action == 'live':
        web_readback(commit, sha(root / 'index.html'), root)
        return
    coordinator = ['node', PEER / 'scripts/dot-deploy.mjs']
    receipt = HOME / '.local/state/testloop-dot-releases' / request / 'receipt.json'
    if args.action == 'rollback':
        saved = read(receipt)
        require(saved['component'] == 'web' and saved['requestedSHA'] == commit and
                saved['target']['indexSHA256'] == sha(root / 'index.html') and
                saved['pins']['manifestSHA256'] == meta['manifestSHA256'], 'Wrong TestLoop request')
        import retention
        retention.backup(saved)
        subprocess.run([*coordinator, 'rollback', request], cwd=PEER, check=True)
        old = saved['rollbackTarget']
        web_readback(old['sourceSHA'], old['indexSHA256'])
        return
    require(re.fullmatch('[a-z0-9][a-z0-9-]{5,79}', request), 'Use a lowercase TestLoop request ID')
    evidence = read(args.evidence)
    require(not evidence.get('simulation'), 'Synthetic evidence cannot authorize deployment')
    link = apk_link()
    if link['sha256'] == LEGACY_APK:
        require(sha(HOME / 'code/happy-local/web' / link['url'].split('/happy/')[1]) == LEGACY_APK,
                'The legacy APK is only allowed while already served')
    # Incremental Web updates retain previously verified, versioned files.
    if not (root / 'assets/windows').exists():
        verify_windows_downloads(HOME / 'code/happy-local/web/assets/windows')
        verify_windows_release_manifest(HOME / 'code/happy-local/web/assets/windows/release.json')
    old = evidence['baseline']
    require(evidence['manifestSHA256'] == meta['manifestSHA256'] and
            re.fullmatch('[0-9a-f]{40}', old['sourceSHA']), 'Wrong Web evidence')
    subprocess.run(['git', 'merge-base', '--is-ancestor', old['sourceSHA'], commit], check=True)
    web_readback(old['sourceSHA'], old['indexSHA256'])
    preflight = json.loads(output(*coordinator, 'preflight', '--web-artifact', args.out,
                                  '--sha', commit, '--evidence', args.evidence, cwd=PEER))['preflight']
    require(preflight['releaseReadiness'] == 'ready_for_web_deploy' and
            preflight['pins']['manifestSHA256'] == meta['manifestSHA256'], 'Web preflight failed')
    verify(args.target, args.out, args.seal, commit)
    artifact = args.out
    # Always stage into TestLoop's private web-artifact directory so every Web release
    # participates in the verified acceptance & retirement chain without creating gaps.
    stage_dir = receipt.parent / 'web-artifact'
    if args.out != stage_dir:
        stage = Path(json.loads(output('node', PEER / 'scripts/dot-release-storage.mjs', 'prepare-web', request, cwd=PEER)))
        require(stage == stage_dir and not any(stage.iterdir()), 'Wrong TestLoop stage')
        for name in ('release.json', 'manifest.json', 'source-sha'):
            shutil.copyfile(args.out / name, stage / name)
        shutil.copytree(root, stage / 'artifact')
        verify('web', stage, args.seal, commit)
        artifact = stage
    subprocess.run([*coordinator, 'deploy', 'web', '--request', request, '--environment', 'happy-local',
                    '--artifact', artifact, '--evidence', args.evidence, '--sha', commit,
                    '--acceptance-scope', '公网、Tailscale 入口与历史列表、下载与访问'], cwd=PEER, check=True)
    deployed = read(receipt)
    require(deployed['status'] == 'deployed_pending_acceptance' and
            deployed['pins'] == preflight['pins'] and deployed['requestedSHA'] == commit,
            'Unexpected Web receipt, check live state')
    web_readback(commit, sha(root / 'index.html'), root)


def dispatch(args, meta, env):
    commit, target = meta['sourceSHA'], args.target
    if args.action == 'rehearse':
        rehearsal(args, commit)
        return
    if target == 'web':
        web(args, meta)
        return
    if target == '8989' and args.action == 'live':
        import preview
        preview.live(commit)
        return
    require(args.request and re.fullmatch('[a-zA-Z0-9_-]{6,80}', args.request), 'Supply --request ID')
    receipt = STATE / target / (args.request + '.json')
    if args.action == 'publish':
        receipt.parent.mkdir(parents=True, exist_ok=True)
    if target == '8989':
        import preview
        preview.switch(args, meta, receipt, write, inventory)
    elif target.endswith('-ota'):
        import mobile
        mobile.remote(target, commit, env, args, receipt, write, verify)
    else:
        switch_files(DOWNLOADS / target, args.action, target, args.out, args.seal, commit, args.request)
