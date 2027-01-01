"""Produce the Windows update feed. The private Ed25519 key stays on the build host."""
import hashlib
import json
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

PIN = Path(__file__).resolve().parents[2] / 'packages/happy-app/src-tauri/src/win_desktop/update-ed25519.pub'
KEY = Path.home() / '.config/happy-windows/update-ed25519.pem'
PUBLIC = 'https://szsp.suitbim.com.cn:7100/happy/assets/windows/'
TEST = 'http://127.0.0.1:28694/'


def message(info):
    body = {k: v for k, v in info.items() if k != 'signature'}
    return json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def verify(info, public=None):
    if public is None:
        public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(PIN.read_text().strip()))
    try:
        public.verify(bytes.fromhex(info['signature']), message(info))
    except (InvalidSignature, KeyError, TypeError, ValueError) as e:
        raise ValueError('Invalid Windows update signature') from e


def sign(info, key, public=None):
    info = dict(info, signature=key.sign(message(info)).hex())
    verify(info, public)
    return info


def file_pin(path, base):
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            digest.update(chunk)
    return dict(url=base + path.name, bytes=path.stat().st_size, sha256=digest.hexdigest())


def create(root, version, number, test):
    if not KEY.is_file() or KEY.is_symlink() or KEY.stat().st_mode & 0o077:
        raise ValueError('Windows signing key missing or not private')
    key = serialization.load_pem_private_key(KEY.read_bytes(), password=None)
    base = TEST if test else PUBLIC
    data = dict(version=version, buildNumber=number,
                desktopVersion=next(line.split()[1] for line in (root / 'VERSION').read_text().splitlines()
                                    if line.startswith('BundledWinDesktop ')),
                installer=file_pin(root / f'HappySetup-{version}-x64.exe', base),
                zip=file_pin(root / f'happy-client-worker-{version}-win-x64.zip', base),
                wsl=file_pin(root / f'happy-worker-wsl2-runtime-{version}-linux-x64.tar.gz', base))
    with (root / 'release.json').open('x') as f:
        json.dump(sign(data, key), f, indent=2)
        f.write('\n')
