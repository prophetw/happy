"""Read the files that consumers actually load, independently of build logs."""
from datetime import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import zipfile

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / 'packages/happy-app'
HOME = Path.home()
PROJECT = '1d018bd8-34db-4b57-a0a9-61f24671153e'
BUNDLE = 'com.prophetwayen.happy.preview'
PACKAGE = 'com.prophetwayen.happy.internal'
CERT = '580792cdc66992c989bc2a8f0aa5646928df9f372c0665231b277f61f28129a2'
RELAY = 'https://szsp.suitbim.com.cn:7100/home-relay'
VERSION = '1.8.0'
RUNTIME = '21'
SDK = Path(os.getenv('ANDROID_HOME', HOME / '.local/share/kid-talk-android/sdk')) / 'build-tools/36.0.0'
LEGACY_APK = '121d47dead48d5d4d6b9695dde39fc490794bf5cde05205fcb4d274456954c82'
FLASH = APP / 'scripts/flashListWeb.cjs'
WINDOWS_HAPPY_PATHS = (
    'deploy/win-client-worker',
    'deploy/win-desktop',
    'deploy/dot-single-host/model-catalog.mjs',
    'packages/happy-app/src-tauri',
    'packages/happy-wire/src',
    'packages/happy-wire/package.json',
    'packages/happy-wire/tsconfig.json',
    'packages/happy-agent/src',
    'packages/happy-agent/bin',
    'packages/happy-agent/skills',
    'packages/happy-agent/package.json',
    'packages/happy-agent/tsconfig.json',
    'packages/happy-cli/src',
    'packages/happy-cli/bin',
    'packages/happy-cli/scripts',
    'packages/happy-cli/tools/archives',
    'packages/happy-cli/package.json',
    'packages/happy-cli/tsconfig.json',
    'patches',
    'scripts/postinstall.cjs',
    'scripts/release/prepare.sh',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
)
# Self-referential download metadata updated after packaging must not trigger a Windows rebuild loop.
WINDOWS_EXCLUDED_PATHS = (
    'packages/happy-app/sources/sync/windowsRelease.json',
)
WINDOWS_PEER_PATHS = (
    'src',
    'package.json',
    'pnpm-lock.yaml',
    'tsconfig.json',
)


def require(ok, why):
    if not ok:
        raise ValueError(why)


def output(*args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs).strip()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def sha(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def one(items):
    value, = items
    return value


def read(path):
    return json.loads(path.read_bytes())


def stamp(platform, commit):
    return f'{platform}:{VERSION}:{RUNTIME}:{commit}'


def hermes(data, platform, commit):
    require(data.startswith(bytes.fromhex('c61fbc03c103191f')) and
            hashlib.sha1(data[:-20]).digest() == data[-20:], 'Hermes header/checksum')
    for marker in ['_estimatedEnds', '_leadingOffset', '_layoutVersion', 'singlePeerConnection',
                   RELAY, stamp(platform, commit)]:
        require(marker.encode() in data, 'Missing Hermes marker ' + marker)


def config(c, platform, commit):
    android = platform == 'android'
    channel = 'android-internal' if android else 'preview'
    require(c['owner'] == 'prophetwayen' and c['slug'] == 'happy' and
            c['extra']['eas']['projectId'] == PROJECT and
            c['updates']['url'] == 'https://u.expo.dev/' + PROJECT and
            c['updates']['requestHeaders']['expo-channel-name'] == channel and
            c['extra']['app']['buildCommitSha'] == commit and
            c['version'] == VERSION and c['runtimeVersion'] == RUNTIME, 'Expo identity/runtime/revision')
    if android:
        require(c['android']['package'] == PACKAGE and not c['android'].get('googleServicesFile')
                and c['name'] == 'Happy 内测', 'Android identity')
    else:
        require(c['ios']['bundleIdentifier'] == BUNDLE and c['name'] == 'Happy (preview)', 'iOS identity')


def apk(file, commit, code, *, existing=False):
    signature = output(SDK / 'apksigner', 'verify', '--verbose', '--print-certs', file)
    require(re.findall(r'Signer #\d+ certificate SHA-256 digest: (\w+)', signature) == [CERT]
            and 'Verified using v2 scheme (APK Signature Scheme v2): true' in signature, 'APK certificate')
    info = output(SDK / 'aapt2', 'dump', 'badging', file)
    require(info.startswith(f"package: name='{PACKAGE}' versionCode='{code}' versionName='{VERSION}'")
            and "application-label:'Happy 内测'" in info and 'application-debuggable' not in info, 'APK badging')
    with zipfile.ZipFile(file) as z:
        require(len(z.namelist()) == len(set(z.namelist())) and not z.testzip(), 'APK CRC/duplicates')
        require({n.split('/')[1] for n in z.namelist() if n.endswith('/libreactnative.so')} ==
                {'x86', 'x86_64', 'armeabi-v7a', 'arm64-v8a'}, 'APK ABIs')
        c = json.loads(z.read('assets/app.config'))
        config(c, 'android', commit)
        require(c['android']['versionCode'] == code, 'Expo versionCode')
        data = z.read('assets/index.android.bundle')
        require(RELAY.encode() in data, 'Embedded Android relay')
        if not existing:
            hermes(data, 'android', commit)


def ota(root, platform, commit):
    meta = read(root / 'metadata.json')
    require(list(meta['fileMetadata']) == [platform] and meta['bundler'] == 'metro', 'OTA platforms')
    files = meta['fileMetadata'][platform]
    for path in [files['bundle']] + [a['path'] for a in files['assets']]:
        f = root / path
        require(f.resolve().is_relative_to(root.resolve()) and f.is_file() and f.stat().st_size, path)
    hermes((root / files['bundle']).read_bytes(), platform, commit)


def ipa(file, commit, team, store):
    require(re.fullmatch('[A-Z0-9]{10}', team), 'Expected personal Apple Team ID')
    with TemporaryDirectory() as tmp:
        subprocess.run(['ditto', '-x', '-k', file, tmp], check=True)
        app = one((Path(tmp) / 'Payload').glob('*.app'))
        info = plistlib.loads((app / 'Info.plist').read_bytes())
        require(info['CFBundleIdentifier'] == BUNDLE and info['CFBundleShortVersionString'] == VERSION
                and int(info['CFBundleVersion']) > 0, 'IPA identity/version')
        expo = plistlib.loads((app / 'Expo.plist').read_bytes())
        require(expo['EXUpdatesURL'] == 'https://u.expo.dev/' + PROJECT and
                expo['EXUpdatesRuntimeVersion'] == RUNTIME and
                expo['EXUpdatesRequestHeaders']['expo-channel-name'] == 'preview', 'IPA Expo identity')
        hermes((app / 'main.jsbundle').read_bytes(), 'ios', commit)
        subprocess.run(['codesign', '--verify', '--deep', '--strict', app], check=True)
        sign = output('codesign', '-dv', '--verbose=4', app, stderr=subprocess.STDOUT)
        require('TeamIdentifier=' + team in sign and 'Authority=Apple Distribution:' in sign, 'Apple signer')
        profile = plistlib.loads(subprocess.check_output(['security', 'cms', '-D', '-i', app / 'embedded.mobileprovision']))
        require(profile['ExpirationDate'] > datetime.utcnow() and team in profile['TeamIdentifier'],
                'Expired or mismatched provisioning profile')
        rights = profile['Entitlements']
        require(rights['application-identifier'] == team + '.' + BUNDLE and not rights.get('get-task-allow')
                and not profile.get('ProvisionsAllDevices') and bool(profile.get('ProvisionedDevices')) != store,
                'Provisioning profile')
        print('iOS build', info['CFBundleVersion'])


def entry(html, fetch, commit, base):
    paths = re.findall(rb"""<script\b[^>]*?\ssrc=["']([^"']+)["']""", html, re.I)
    require(paths and len(paths) == len(set(paths)), 'Missing/duplicate entry scripts')
    chunks = {}
    for raw in paths:
        name = raw.decode()
        require(name.startswith(base) and re.fullmatch(r'_expo/static/js/web/[\w.-]+\.js', name[len(base):]),
                'Unexpected script ' + name)
        chunks[name] = fetch(name[len(base):])
    bundle = b'\n'.join(chunks.values())
    revisions = set(re.findall(rb'buildCommitSha["\\ :]+([a-f0-9]{40})', bundle))
    require(revisions == {commit.encode()}, 'Entry revision mismatch ' + str(revisions))
    flash(bundle)
    return chunks


def flash(bundle):
    subprocess.run(['node', '-e', "require(process.argv[1]).verifyBundle(require('fs').readFileSync(0,'utf8'))",
                    FLASH], input=bundle, check=True)


def windows_release_info():
    info = read(APP / 'sources/sync/windowsRelease.json')
    version = info['version']
    require(re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}-win-native\+[a-f0-9]{12}', version),
            'Windows download version')
    build = info.get('buildNumber')
    require(type(build) is int and 0 < build <= 2**53 - 1, 'Invalid Windows buildNumber')
    desktop_version = info.get('desktopVersion')
    if desktop_version is not None:
        require(isinstance(desktop_version, str) and re.fullmatch(r'[A-Za-z0-9._+-]{1,96}', desktop_version),
                'Invalid Windows desktopVersion')
    base = RELAY.removesuffix('/home-relay') + '/happy/assets/windows/'
    files = {}
    for key, name in [('zip', f'happy-client-worker-{version}-win-x64.zip'),
                      ('wsl', f'happy-worker-wsl2-runtime-{version}-linux-x64.tar.gz')]:
        pin = info[key]
        require(pin['url'] == base + name and re.fullmatch('[a-f0-9]{64}', pin['sha256'])
                and pin['bytes'] > 0, 'Invalid Windows download ' + key)
        files[name] = pin
    if 'installer' in info or 'signature' in info:
        import windows_update
        windows_update.verify(info)
        name = f'HappySetup-{version}-x64.exe'
        require(info['installer']['url'] == base + name, 'Windows installer origin')
        files[name] = info['installer']
    return info, files


def windows_downloads():
    _, files = windows_release_info()
    return files


def windows_release_manifest_bytes():
    info, _ = windows_release_info()
    if 'installer' in info:
        return (json.dumps(info, indent=2) + '\n').encode('utf-8')
    payload = {
        'version': info['version'],
        'buildNumber': info['buildNumber'],
        **({'desktopVersion': info['desktopVersion']} if info.get('desktopVersion') else {}),
        'zip': info['zip'],
        'wsl': info['wsl'],
    }
    return (json.dumps(payload, indent=2) + '\n').encode('utf-8')


def verify_windows_release_manifest(path):
    file = Path(path)
    require(file.is_file() and not file.is_symlink(), 'Missing Windows release.json')
    raw = file.read_bytes()
    expected = windows_release_manifest_bytes()
    # The pinned public release predates BuildNumber. Preserve its exact bytes
    # during Web-only deploys until the first numbered ZIP replaces it.
    if raw != expected:
        legacy = json.loads(expected)
        if legacy['version'] == '0.5.0-win-native+1e1f591a53e7' and legacy.pop('buildNumber') == 4343:
            expected = (json.dumps(legacy, indent=2) + '\n').encode()
    require(raw == expected, 'Windows release.json mismatch')


def verify_windows_downloads(directory):
    for name, pin in windows_downloads().items():
        file = directory / name
        require(file.is_file() and not file.is_symlink() and file.stat().st_size == pin['bytes']
                and sha(file) == pin['sha256'], 'Windows download mismatch ' + name)
    version_file = directory / 'VERSION'
    info, _ = windows_release_info()
    if version_file.is_file() and not version_file.is_symlink() and info.get('desktopVersion'):
        fields = dict(line.split(' ', 1) for line in version_file.read_text().splitlines()[1:] if ' ' in line)
        if 'BuildNumber' in fields or info['version'] != '0.5.0-win-native+1e1f591a53e7':
            require(fields.get('BuildNumber') == str(info['buildNumber']), 'Windows buildNumber mismatch')
        require(fields.get('BundledWinDesktop') == info['desktopVersion'], 'Windows desktopVersion mismatch')


def _matches_prefix(path, prefixes):
    return any(path == p or path.startswith(p + '/') for p in prefixes)


def _windows_change_category(path):
    if _matches_prefix(path, ('deploy/win-desktop', 'packages/happy-app/src-tauri')):
        return 'desktop-shell'
    if _matches_prefix(path, ('deploy/win-client-worker', 'deploy/dot-single-host/model-catalog.mjs')):
        return 'packaging'
    if _matches_prefix(path, ('packages/happy-app',)):
        return 'embedded-web'
    if _matches_prefix(path, ('packages/happy-wire', 'packages/happy-agent', 'packages/happy-cli')):
        return 'worker-cli'
    return 'deps-patches'


def _git_changed_files(repo, base_sha, target_sha, prefixes, excluded=()):
    if not (repo and re.fullmatch('[a-f0-9]{40}', base_sha or '') and re.fullmatch('[a-f0-9]{40}', target_sha or '')):
        return None, 'baseline_invalid'
    if base_sha == target_sha:
        return [], None
    anc = subprocess.run(['git', 'merge-base', '--is-ancestor', base_sha, target_sha], cwd=repo, check=False)
    if anc.returncode != 0:
        return None, 'baseline_not_ancestor'
    raw = output('git', 'diff', '--name-only', f'{base_sha}..{target_sha}', cwd=repo)
    files = [
        line.strip() for line in raw.splitlines()
        if line.strip() and _matches_prefix(line.strip(), prefixes) and not _matches_prefix(line.strip(), excluded)
    ]
    return sorted(set(files)), None


def windows_rebuild_plan(commit, peer, *, repo=ROOT, peer_repo=None, baseline_file=None, release_info=None, current_lock=None):
    """Compare HEAD and peer TestLoop commit against the current delivered Windows release."""
    bfile = Path(baseline_file) if baseline_file is not None else HOME / '.local/share/happy-releases/windows/current/release.json'
    try:
        meta = read(bfile)
    except Exception:
        return dict(needed=True, reason='no_baseline', baseline=None, happyChanged=[], peerChanged=[], categories=[], metadataPending=False)
    base_sha = meta.get('sourceSHA', '')
    base_peer = meta.get('testloop', '')
    if meta.get('target') != 'windows' or not re.fullmatch('[a-f0-9]{40}', base_sha) or not re.fullmatch('[a-f0-9]{40}', base_peer):
        return dict(needed=True, reason='invalid_baseline', baseline=None, happyChanged=[], peerChanged=[], categories=[], metadataPending=False)
    base_version = '0.5.0-win-native+' + base_sha[:12]
    info = release_info
    if info is None:
        try:
            info = read(APP / 'sources/sync/windowsRelease.json')
        except Exception:
            info = None
    metadata_pending = bool(info and info.get('version') != base_version)
    baseline = dict(sourceSHA=base_sha, testloop=base_peer, version=base_version)
    happy_changed, happy_err = _git_changed_files(repo, base_sha, commit, WINDOWS_HAPPY_PATHS, WINDOWS_EXCLUDED_PATHS)
    if happy_err:
        return dict(needed=True, reason=happy_err, baseline=baseline, happyChanged=[], peerChanged=[], categories=[], metadataPending=metadata_pending)
    peer_changed, peer_err = _git_changed_files(peer_repo, base_peer, peer, WINDOWS_PEER_PATHS)
    if peer_err:
        return dict(needed=True, reason='peer_' + peer_err, baseline=baseline, happyChanged=happy_changed, peerChanged=[], categories=[], metadataPending=metadata_pending)
    lock = current_lock if current_lock is not None else sha(repo / 'pnpm-lock.yaml')
    categories = sorted({_windows_change_category(p) for p in happy_changed})
    if peer_changed:
        categories.append('peer-testloop')
        categories.sort()
    if lock != meta.get('lock'):
        if 'deps-patches' not in categories:
            categories.append('deps-patches')
        categories.sort()
        return dict(needed=True, reason='lock_changed', baseline=baseline, happyChanged=happy_changed,
                    peerChanged=peer_changed, categories=categories, metadataPending=metadata_pending)
    if happy_changed and peer_changed:
        reason = 'happy_and_peer_changed'
    elif happy_changed:
        reason = 'happy_changed'
    elif peer_changed:
        reason = 'peer_changed'
    else:
        reason = 'no_changes'
    return dict(needed=bool(happy_changed or peer_changed), reason=reason, baseline=baseline,
                happyChanged=happy_changed, peerChanged=peer_changed, categories=categories, metadataPending=metadata_pending)


def web(root, commit, live=False):
    html = (root / 'index.html').read_bytes()
    chunks = entry(html, lambda n: (root / n).read_bytes(), commit, '/happy/')
    require(gzip.decompress((root / 'index.html.gz').read_bytes()) == html, 'Web gzip index')
    configs = re.findall(rb'window\.__HAPPY_CONFIG__\s*=\s*([^<;]+)', html)
    require(json.loads(one(configs)) == {'serverUrl': RELAY}, 'Gateway config')
    require(sha(root / 'canvaskit.wasm') == sha(APP / 'public/canvaskit.wasm'), 'Web CanvasKit')
    link = apk_link()
    bundle = b''.join(chunks.values())
    require(link['url'].encode() in bundle, 'Web APK link')
    downloads = windows_downloads()
    require(all(pin['url'].encode() in bundle for pin in downloads.values()), 'Web Windows links')
    directory = root / 'assets/windows'
    if directory.exists():
        expected = set(downloads) | {'release.json'}
        require(live or {p.name for p in directory.iterdir()} == expected, 'Unexpected Windows assets')
        verify_windows_downloads(directory)
        verify_windows_release_manifest(directory / 'release.json')
    file = root / link['url'].split('/happy/')[1]
    require(sha(file) == link['sha256'] and file.stat().st_size == link['bytes'], 'Web APK digest/size')
    # The already distributed vc3 predates the JS stamp. Never exempt another file.
    legacy = link['sha256'] == LEGACY_APK
    apk(file, link['source'], link['code'], existing=legacy)


def apk_link():
    text = (APP / 'sources/sync/mobileConnect.ts').read_text().split('export const ANDROID_APK = {')[1].split('}')[0]
    def field(name):
        return one(re.findall(r"\b" + name + r": '?([\w:/.-]+)", text))
    link = dict(url=field('url'), code=int(field('versionCode')), bytes=int(field('bytes')),
                sha256=field('sha256'), source=field('sourceSHA'))
    require(field('version') == VERSION and link['url'] == RELAY.removesuffix('/home-relay') +
            f"/happy/assets/android/Happy-{field('version')}-{link['code']}-{link['sha256'][:12]}.apk", 'APK URL')
    return link


def windows(root, commit, peer):
    version = '0.5.0-win-native+' + commit[:12]
    zipfile_name = f'happy-client-worker-{version}-win-x64.zip'
    wsl = f'happy-worker-wsl2-runtime-{version}-linux-x64.tar.gz'
    require(re.fullmatch('[0-9a-f]{40}', peer), 'TestLoop SHA')
    hashes = {name: sha(root / name) for name in [zipfile_name, wsl]}
    # Older receipts intentionally contain just the ZIP and optional component.
    native = b'build-installer.ps1' in subprocess.check_output(
        ['git', 'show', commit + ':deploy/win-client-worker/build-win-package.sh'], cwd=ROOT)
    if native:
        import windows_update as update
        exe = f'HappySetup-{version}-x64.exe'
        with (root / exe).open('rb') as f:
            require(f.read(2) == b'MZ', 'Missing native installer')
        hashes[exe] = sha(root / exe)
        feed = read(root / 'release.json')
        update.verify(feed)
        require(feed['version'] == version, 'Installer version mismatch')
        base = update.TEST if feed['installer']['url'].startswith(update.TEST) else update.PUBLIC
        for key, file in [('installer', exe), ('zip', zipfile_name), ('wsl', wsl)]:
            require(feed[key] == dict(url=base + file, bytes=(root / file).stat().st_size, sha256=hashes[file]),
                    'Signed file mismatch ' + key)
    require((root / 'ARTIFACTS.sha256').read_text().splitlines() ==
            [v + '  ' + k for k, v in hashes.items()], 'Windows outer checksums')
    for name, value in hashes.items():
        require((root / (name + '.sha256')).read_text().strip() == value + '  ' + name, 'Windows sidecar')
    with zipfile.ZipFile(root / zipfile_name) as z:
        def get(name):
            return z.read('happy-win/' + name)
        names = z.namelist()
        require(len(names) == len(set(names)) and all(n.startswith('happy-win/') and '..' not in Path(n).parts
                and not (i.external_attr >> 16) & 0o170000 == 0o120000 for n, i in zip(names, z.infolist())),
                'Windows ZIP paths')
        for name in ['VERSION', 'SHA256SUMS', 'README-WINDOWS.md']:
            require((root / name).read_bytes() == get(name), 'Windows metadata mismatch ' + name)
        lines = get('VERSION').decode().splitlines()
        # Already delivered legacy packages must still verify for rollback.
        numbered = [line for line in lines if line.startswith('BuildNumber ')]
        if numbered or b'BUILD_NUMBER=' in subprocess.check_output(
                ['git', 'show', commit + ':deploy/win-client-worker/build-win-package.sh'], cwd=ROOT):
            number = subprocess.check_output(['git', 'rev-list', '--count', commit], cwd=ROOT, text=True).strip()
            require(numbered == ['BuildNumber ' + number], 'Windows buildNumber mismatch')
            if native:
                require(feed['buildNumber'] == int(number), 'Signed buildNumber mismatch')
        require(lines[:3] == [version, 'Happy ' + commit, 'TestLoop ' + peer] and
                'DefaultRuntimeMode windows' in lines and 'BundledWinNode v22.22.0' in lines and
                'BundledWinCodex 0.173.0-win32-x64' in lines, 'Worker version')
        require('Wsl2OptionalComponent ' + wsl in lines and
                'Wsl2OptionalComponentBytes ' + str((root / wsl).stat().st_size) in lines and
                'Wsl2LinuxNode v22.22.0' in lines and 'Wsl2LinuxCodex 0.173.0-linux-x64' in lines,
                'WSL version')
        defaults = json.loads(get('defaults.json'))
        expected_web = RELAY.removesuffix('/home-relay') + '/happy/'
        require(defaults['defaultRelayUrl'].rstrip('/') == RELAY and defaults['wsl2Component']['sha256'] == hashes[wsl]
                and defaults.get('defaultFormalWebUrl') == expected_web
                and 'Wsl2OptionalComponentSha256 ' + hashes[wsl] in lines, 'WSL or relay mismatch')
        require(not any(n.startswith('happy-win/web/') for n in names), 'Unexpected duplicate web/ bundle in Windows ZIP')
        require('happy-win/launcher/server.mjs' in names, 'Missing launcher/server.mjs')
        for name in ['HappyDesktop.exe', 'runtime-win/node.exe', 'runtime-win/codex/bin/codex.exe']:
            require(get(name).startswith(b'MZ'), name)
        desktop_sha = digest(get('HappyDesktop.exe'))
        require('BundledWinDesktopSha256 ' + desktop_sha in lines, 'Desktop binary digest mismatch')
        files = {n[10:] for n in names if not n.endswith('/')} - {'SHA256SUMS'}
        for line in get('SHA256SUMS').decode().splitlines():
            h, name = line.split('  ', 1)
            files.remove(name)
            require(h == digest(get(name)), name)
        require(not files, 'Incomplete Windows checksums')
        with z.open('happy-win/worker-runtime-win-x64.tar.gz') as data, tarfile.open(fileobj=data, mode='r|gz') as ar:
            members = {m.name.removeprefix('./') for m in ar if m.isfile() and (native or m.size)}
            if native:
                listed = set(get('program-files.txt').decode().splitlines())
                expected = {n[10:] for n in names if n.startswith(
                    ('happy-win/launcher/', 'happy-win/runtime-win/', 'happy-win/scripts/')) and not n.endswith('/')}
                expected.update('worker-win/' + n for n in members)
                require(expected == {n for n in listed if not n.endswith('/')}, 'Windows program manifest incomplete')
                require(any(n.startswith('shared-') and n.endswith('.mjs') for n in members)
                        and not any(n.endswith(('.d.ts', '.d.cts', '.d.mts')) for n in members),
                        'Untrimmed Windows worker')
            require({'worker-bootstrap.mjs', 'testloop.mjs', 'packages/happy-cli/dist/daemon/automationMain.mjs',
                     'packages/happy-cli/bin/happy-hosted-dot.mjs',
                     'packages/happy-cli/dist/codex/hostedDotLifecycle.cjs',
                     'packages/happy-cli/dist/codex/hostedDotAuthority.mjs',
                     'gateways/assistant-hosted-host-read-gateway.mjs',
                     'gateways/assistant-hosted-memory-gateway.mjs',
                     'gateways/assistant-hosted-todo-gateway.mjs',
                     'gateways/assistant-hosted-mcp-gateway.mjs',
                     'gateways/assistant-hosted-tools-gateway.mjs',
                     'packages/happy-cli/tools/unpacked/rg.exe', 'packages/happy-wire/dist/index.mjs'} <= members, 'Worker files')
    with tarfile.open(root / wsl, mode='r|gz') as ar:
        members = {m.name.removeprefix('./') for m in ar if m.isfile() and m.size}
        require({'node/bin/node', 'codex/bin/codex', 'worker-bootstrap.mjs',
                 'packages/happy-cli/dist/daemon/automationMain.mjs', 'packages/happy-cli/tools/unpacked/rg',
                 'packages/happy-wire/dist/index.mjs'} <= members, 'WSL runtime')
