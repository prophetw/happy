"""Retention follows actual transitions. Legacy or unrelated directories never become owned."""
from contextlib import contextmanager, nullcontext
import gzip
import json
import os
from pathlib import Path
import re
import subprocess
import time

from artifacts import require, output, read, sha, digest, one
import artifacts as a
from main import PEER, artifact_matches, git, inventory, write
import preview
import storage as s

WIN_ASSET_RE = re.compile(
    r'^happy-(?:client-worker|worker-wsl2-runtime)-(0\.5\.0-win-native\+[a-f0-9]{12})-(?:win-x64\.zip|linux-x64\.tar\.gz)$'
)
WIN_VER_RE = re.compile(r'0\.5\.0-win-native\+[a-f0-9]{12}')
LIVE_8989_DROPIN_NAME = '~999999-happy-dev-live.conf'


def directory(target, request):
    require(re.fullmatch(r'[A-Za-z0-9_-]{6,80}', request), 'Invalid request')
    return s.STATE / target / 'builds' / request


def receipt(target, rid):
    if target == 'web':
        return s.TESTLOOP / rid / 'receipt.json'
    if target == '8989' or target.endswith('-ota'):
        return s.STATE / target / (rid + '.json')
    return s.DOWNLOADS / target / rid / 'handoff.json'


def deployed(target, rid, commit):
    if target == 'web':
        return s.LIVE
    if target == '8989':
        return s.FIXED / commit
    if target.endswith('-ota'):
        return directory(target, rid) / 'artifact'
    return s.DOWNLOADS / target / rid / 'artifact'


def web_files(root, files):
    for item in files:
        p = root / item['path']
        require(p.resolve(strict=True) == p and p.is_relative_to(root), 'Web 路径变化')
        require(p.stat().st_size == item['bytes'] and sha(p) == item['sha256'], 'Web 资源变化 ' + str(p))


def backup(r):
    d = s.TESTLOOP / r['requestId']
    old = r['rollbackTarget']
    html = (d / 'index.html').read_bytes()
    require(digest(html) == old['indexSHA256'] and gzip.decompress((d / 'index.html.gz').read_bytes()) == html,
            'Web 冷备变化')
    for item in old['assets']:
        f = s.LIVE / item['path']
        require(f.resolve(strict=True) == f and f.is_relative_to(s.LIVE) and sha(f) == item['sha256'],
                'Web 回退入口变化')


def published(args, meta):
    if args.out != directory(args.target, args.request):
        return
    path = receipt(args.target, args.request)
    dest = deployed(args.target, args.request, meta['sourceSHA'])
    write(args.out / 'published.json', dict(request=args.request, seal=args.seal, receipt=sha(path),
          installed=s.identity(dest), sourceSHA=meta['sourceSHA'], target=args.target))


def confirm(args):
    proof = read(args.evidence)
    record = read(args.out / 'published.json')
    require(not proof.get('simulation') and proof['status'] == 'passed' and
            proof['request'] == record['request'] == args.request and
            proof['target'] == record['target'] == args.target and
            proof['seal'] == record['seal'] == args.seal and proof['sourceSHA'] == record['sourceSHA']
            and proof['rollbackVerified'] is True and proof['checks'] and isinstance(proof['checks'], list),
            '缺少相符的独立验收及恢复核验')
    accepted = args.out / 'accepted.json'
    path = receipt(args.target, args.request)
    require(sha(path) == record['receipt'], '发布回执已变化')
    if accepted.exists():
        require(read(accepted)['proof'] == proof, '验收记录不一致')
        return
    if args.target == 'web':
        r = read(path)
        backup(r)
        journal = path.parent / 'web-stage-result.json'
        if not journal.exists():
            cmd = ['node', PEER / 'scripts/dot-release-storage.mjs']
            plan = json.loads(output(*cmd, 'preview-web', args.request, cwd=PEER))
            result = json.loads(output(*cmd, 'accept-web', args.request, plan['fingerprint'], cwd=PEER))
            args.removed = result['allocatedBytes']
        result = read(journal)
        require(result['state'] == 'released' and result['receiptSHA256'] == record['receipt']
                and result['id'] == args.request, 'Web 验收未完成')
    write(accepted, dict(published=sha(args.out / 'published.json'), proof=proof, at=time.time()))


def lock_digest(commit):
    return digest(subprocess.check_output(['git', 'show', commit + ':pnpm-lock.yaml']))


def point(target, rid, installed_only=False):
    out = s.private(directory(target, rid))
    require(not os.path.lexists(out / '.keep'), '发布被标记保留 ' + str(out))
    recorded = read(out / 'published.json')
    if installed_only and not (out/'accepted.json').exists():
        require(target in ('windows', '8989'), '不支持的交付类型')
        meta = sealed_build(out, target, recorded['seal'])
        commit = meta['sourceSHA']
        path = receipt(target, rid)
        s.identity(path)
        dest = deployed(target, rid, commit)
        require(recorded['target'] == target and recorded['request'] == rid and recorded['sourceSHA'] == commit
                and recorded['installed'] == s.identity(dest) and sha(path) == recorded['receipt']
                and read(path)['seal'] == recorded['seal'] and inventory(dest, target == '8989') == read(out/'manifest.json'),
                '未通过交付核验')
        rec = read(path)
        if target == '8989':
            _verify_8989_fixed_dir(dest, commit)
            drop = Path(rec['drop'])
            require(drop.parent == preview.OVERLAYS and not drop.is_symlink() and
                    drop.read_text() == preview.overlay(dest), '覆盖配置变化')
        else:
            require(sha(dest.parent/'release.json') == recorded['seal'] and
                    sha(dest.parent/'manifest.json') == meta['manifestSHA256'], '交付清单变化')
        return out, dest, commit, rec, sha(out/'published.json')
    accepted = read(out / 'accepted.json')
    proof = accepted['proof']
    meta = read(out / 'release.json')
    commit = meta['sourceSHA']
    path = receipt(target, rid)
    for f in [path, out/'published.json', out/'accepted.json', out/'manifest.json', out/'release.json', out/'source-sha']:
        s.identity(f)
        require(f.is_file() and f.stat().st_nlink == 1, '回退材料共享或不是普通文件')
    require(re.fullmatch('[a-f0-9]{40}', commit) and proof['target'] == recorded['target'] == meta['target'] == target
            and recorded['request'] == proof['request'] == rid and recorded['sourceSHA'] == proof['sourceSHA'] == commit
            and accepted['published'] == sha(out / 'published.json') and proof['status'] == 'passed'
            and proof['rollbackVerified'] is True and not proof.get('simulation') and proof['checks']
            and proof['seal'] == recorded['seal'] == sha(out / 'release.json')
            and sha(out / 'manifest.json') == meta['manifestSHA256']
            and (out / 'source-sha').read_text().strip() == commit
            and sha(path) == recorded['receipt'], '原始 seal、清单、验收或发布回执变化')
    require(lock_digest(commit) == meta['lock'],
            '原提交锁文件不可恢复')
    git('cat-file', '-e', commit + ':scripts/release/retention.py')
    dest = deployed(target, rid, commit)
    require(s.identity(dest) == recorded['installed'], '已安装路径变化')
    files = read(out / 'manifest.json')
    r = read(path)
    if target == 'web':
        require(r['component'] == 'web' and r['requestId'] == rid and r['direction'] == 'forward' and
                r['pins']['manifestSHA256'] == meta['manifestSHA256'] and r['requestedSHA'] == commit
                and r['status'] == 'deployed_pending_acceptance' and not r['activeStep'] and
                not (path.parent / 'retired.json').exists() and
                read(path.parent / 'web-stage-result.json')['receiptSHA256'] == sha(path), 'Web 未验收或已退役')
        backup(r)
        web_files(dest, files)
    else:
        require(r['seal'] == recorded['seal'] and inventory(dest, target == '8989') == files, '交付内容变化')
        if target == '8989':
            drop = Path(r['drop'])
            require(drop.parent == preview.OVERLAYS and drop.read_text() == preview.overlay(dest)
                    and not drop.is_symlink(), '覆盖配置变化')
            subprocess.run(['sha256sum', '--quiet', '-c', 'fixed-entry.sha256'], cwd=dest, check=True)
        elif not target.endswith('-ota'):
            require(sha(dest.parent / 'release.json') == r['seal'] and
                    sha(dest.parent / 'manifest.json') == meta['manifestSHA256'] and
                    (dest.parent / 'source-sha').read_bytes() == (out / 'source-sha').read_bytes(), '交付清单变化')
    return out, dest, commit, r, sha(out / 'accepted.json')


def generated_only(root):
    # These transient outputs are intentionally excluded from the sealed Metro tree.
    for part, pattern in [
        ('metro-8989',
         r'(?:node-compile-cache/[\w.-]+/[0-9a-f]+'
         r'|metro-cache/[0-9a-f]{2}/[0-9a-f]+'
         r'|metro-file-map-[0-9a-f]+-[0-9a-f]+'
         r'|v8-compile-cache-\d+/[\w.-]+/[\w.@-]+\.(?:BLOB|MAP))'),
        ('packages/happy-app/.expo',
         r'(?:README\.md|devices\.json|types/router\.d\.ts'
         r'|web/cache/production/images/favicon/[\w.-]+/favicon-\d+\.png)')
    ]:
        cache = root / part
        if cache.exists():
            for f in cache.rglob('*'):
                require(not f.is_symlink() and (f.is_dir() or re.fullmatch(pattern, str(f.relative_to(cache)))),
                        '未知运行材料 ' + str(f))


def keep_versions(target):
    raw = os.environ.get('DOT_RECOVERY_KEEP', '2')
    require(re.fullmatch(r'[2-9]|[1-9]\d', raw), 'Invalid DOT_RECOVERY_KEEP')
    return int(raw) + 1


def _verify_8989_live(dest, r, state):
    require(state['ActiveState'] == 'active'
            and state['WorkingDirectory'] == str(dest / 'packages/happy-app')
            and state['DropInPaths'].split()[-1] == r['drop']
            and str(dest / 'launch-8989.py') in state['ExecStart'], '8989 版本变化')
    require(_process_cwd(state['MainPID']) == dest / 'packages/happy-app', '8989 活进程工作目录变化')


def _process_cwd(pid):
    require(pid.isdigit() and int(pid) > 0, '8989 缺少在服进程')
    proc = Path('/proc', pid)
    require(proc.stat().st_uid == os.getuid(), '8989 进程属主不符')
    return (proc/'cwd').resolve(strict=True)


def _verify_8989_fixed_dir(dest, expected_sha=None):
    require(re.fullmatch(r'[a-f0-9]{40}', dest.name) and not dest.is_symlink() and dest.is_dir(), '无效 8989 目录')
    require(not os.path.lexists(dest / '.keep'), '发布被标记保留 ' + str(dest))
    s.identity(dest)
    source_file = dest / 'source-sha'
    fixed_entry = dest / 'fixed-entry.sha256'
    require(source_file.is_file() and not source_file.is_symlink()
            and fixed_entry.is_file() and not fixed_entry.is_symlink(), '缺少 8989 清单')
    commit = source_file.read_text().strip()
    require(commit == dest.name and (expected_sha is None or commit == expected_sha), '8989 提交不匹配')
    subprocess.run(['sha256sum', '--quiet', '-c', 'fixed-entry.sha256'], cwd=dest, check=True)
    git('merge-base', '--is-ancestor', commit, 'main')
    return commit


def _receipt_hash_matches(directory, expected):
    for f in directory.iterdir():
        if f.is_file() and not f.is_symlink() and re.fullmatch(r'(?:receipt|web-retry(?:-\d+)?)\.json', f.name):
            if sha(f) == expected:
                return True
    return False


def versions(target, current, remote=None, maintenance=False, now=None):
    """Only walk back along verified handoffs. Missing proof is a boundary."""
    jobs = {}
    keep = keep_versions(target)
    root = directory(target, current).parent
    accepted = {}
    for d in sorted(root.iterdir()):
        if not d.is_dir():
            continue
        if d.is_symlink() or not (d / ('published.json' if maintenance else 'accepted.json')).is_file():
            s.emit(path=str(d), retained='未验收、失败或未知目录')
            continue
        rec = read(d / 'published.json')
        accepted[d.name] = rec['sourceSHA']
    head = point(target, current, maintenance)
    out, dest, commit, r, proof = head
    head_r, head_proof = r, proof
    state = None
    if target == '8989':
        for pending in (s.STATE / target).glob('*.pending'):
            require(pending.with_suffix('.json').is_file(), '未完成的 8989 切换 ' + str(pending))
        state = preview.state()
        _verify_8989_live(dest, r, state)
    elif target.endswith('-ota'):
        for pending in (s.STATE / target).glob('*.pending'):
            done = pending.name.removesuffix('.pending').removesuffix('.publish') + '.json'
            require(pending.with_name(done).is_file(), '未完成的 OTA 操作 ' + str(pending))
        require(remote and remote[0] == r['after'], 'OTA 仅在验收远端回读后轮换')
    elif target != 'web':
        require((dest.parent.parent / 'current').readlink() == Path(current), '交付指针变化')
    candidate = out / 'artifact'
    if dest != candidate and os.path.lexists(candidate) and not maintenance:
        if target == '8989':
            generated_only(candidate)
        require(s.identity(candidate) == read(out / 'release.json')['artifactIdentity'] and
                artifact_matches(candidate, target, out / 'manifest.json'), '原构建副本变化')
        jobs[candidate] = (proof, target == '8989', target == '8989')
    if target == 'web':
        return {p: (s.fingerprint([[proof], proof]), links, hardlinks) for p, (proof, links, hardlinks) in jobs.items()}
    seen, chain, pins = set(), set(), []
    kept_drops = set()
    kept_label = f'当前及最近 {keep - 1} 个恢复点'
    while True:
        require(commit not in seen, '恢复链重复版本')
        seen.add(commit)
        pins.append(proof)
        recent = maintenance and target != '8989' and not (out/'accepted.json').exists() and (
            (time.time() if now is None else now) - (out/'published.json').stat().st_mtime < s.DAY)
        if len(seen) <= keep or recent:
            s.emit(path=str(dest), retained=kept_label if len(seen) <= keep else '发布后保留 24 小时', sourceSHA=commit)
            if target == '8989':
                kept_drops.add(r['drop'])
        else:
            if target == '8989':
                # Only retire a fully shadowed, owned overlay together with its own tree.
                drop = Path(r['drop'])
                require(state['DropInPaths'].split().count(str(drop)) == 1 and
                        all(str(dest) not in Path(p).read_text() for p in state['DropInPaths'].split()
                            if p != str(drop) and Path(p).is_file()), '其它覆盖仍引用')
                require(not any(p.name != out.name+'.json' and read(p).get('old') == commit and
                                p.stem not in chain for p in (s.STATE / target).glob('*.json')), '额外回退引用')
                generated_only(dest)
                jobs[drop] = (proof, False, False)
                jobs[dest] = (proof, True, True)
            elif target.endswith('-ota'):
                jobs[dest] = (proof, False, False)
            else:
                require({p.name for p in dest.parent.iterdir()} ==
                        {'source-sha','release.json','manifest.json','artifact','handoff.json'}, '交付包含额外文件')
                for p in dest.parent.parent.iterdir():
                    if p.name == 'current' or p.name in chain or not p.is_dir():
                        continue
                    require(not p.is_symlink() and (read(p / 'handoff.json')['previous'] or {}).get('name') != out.name,
                            '额外交付引用')
                # Keep the handoff receipt and all sealed metadata as delivery evidence.
                jobs[dest] = (proof, False, False)
        chain.add(out.name)
        if target == '8989' or target.endswith('-ota'):
            prior = r['old'] if target == '8989' else r['before']['gitCommitHash']
            ids = [name for name, rev in accepted.items() if rev == prior]
            if not ids:
                break
            name = one(ids)
        else:
            if not r['previous'] or r['previous']['name'] not in accepted:
                break
            name = r['previous']['name']
        parent = deployed(target, name, accepted[name])
        # Retired Windows payloads leave signed handoff metadata. Follow only
        # intact handoffs after establishing the full live rollback window.
        while maintenance and target == 'windows' and len(seen) >= keep and not parent.exists():
            require(name not in chain and not os.path.lexists(parent), '交接链异常')
            bridge = directory(target, name)
            pub = read(bridge / 'published.json')
            handoff = receipt(target, name)
            require(pub['request'] == name and pub['target'] == target and sha(handoff) == pub['receipt']
                    and read(handoff)['seal'] == pub['seal'] == sha(parent.parent/'release.json'), '历史交接变化')
            r = read(handoff)
            chain.add(name)
            if not r['previous'] or r['previous']['name'] not in accepted:
                break
            name = r['previous']['name']
            parent = deployed(target, name, accepted[name])
        if not parent.exists() and len(seen) >= keep:
            break
        prev = point(target, name, maintenance)
        if target == '8989':
            drops = state['DropInPaths'].split()
            require(drops.index(prev[3]['drop']) + 1 == drops.index(r['drop']) and
                    sha(prev[1] / 'fixed-entry.sha256') == r['rollback'], '8989 回退链不连续')
        elif target.endswith('-ota'):
            require(r['before'] == prev[3]['after'] and (len(seen) > keep - 1 or r['before'] in remote),
                    'OTA 回退组未核实')
        else:
            require(r['previous']['files'] == inventory(prev[1].parent), '交接冷备变化')
        out, dest, commit, r, proof = prev

    # For 8989: if the immediately previous rollback version is an existing fixed release
    # (e.g. published prior to managed builds/ tracking), verify its integrity and drop-in
    # adjacency to establish the required rollback window, then retire
    # strictly older shadowed fixed releases under FIXED and OVERLAYS.
    if target == '8989' and state:
        drops = state['DropInPaths'].split()
        if len(seen) < keep:
            prior_commit = r['old']
            prior_dest = s.FIXED / prior_commit
            idx = drops.index(r['drop'])
            while idx > 0 and prior_dest.exists() and prior_commit not in seen and len(seen) < keep:
                prior_drop = Path(drops[idx - 1])
                try:
                    _verify_8989_fixed_dir(prior_dest, prior_commit)
                    require((idx != drops.index(r['drop']) or sha(prior_dest / 'fixed-entry.sha256') == r['rollback'])
                            and prior_drop.parent == preview.OVERLAYS
                            and not prior_drop.is_symlink()
                            and prior_drop.read_text() == preview.overlay(prior_dest), '8989 上一版本回退凭据不符')
                    seen.add(prior_commit)
                    kept_drops.add(str(prior_drop))
                    pins.append(sha(prior_dest / 'fixed-entry.sha256'))
                    s.emit(path=str(prior_dest), retained=kept_label, sourceSHA=prior_commit)
                    idx -= 1
                    if idx > 0 and len(seen) < keep:
                        prev_drop = Path(drops[idx-1])
                        prior_dest = Path(one(line.split('=',1)[1] for line in prev_drop.read_text().splitlines()
                                              if line.startswith('WorkingDirectory='))).parents[1]
                        require(prior_dest.parent == s.FIXED, '非受管路径')
                        prior_commit = prior_dest.name
                except Exception as exc:
                    s.emit(path=str(prior_dest), retained='8989 上一版本未通过核验，停止旧版轮换', reason=str(exc))
                    break
        if len(seen) >= keep and kept_drops:
            oldest_kept_idx = min(drops.index(d) for d in kept_drops)
            kept_drop_texts = [Path(p).read_text() for p in kept_drops]
            for old_dest in sorted(s.FIXED.iterdir()):
                if old_dest.name in seen or old_dest in jobs:
                    continue
                if old_dest.is_symlink() or not old_dest.is_dir():
                    s.emit(path=str(old_dest), retained='非固定目录，跳过')
                    continue
                try:
                    _verify_8989_fixed_dir(old_dest)
                    require(old_dest.name != head_r['old'], '当前回退目标保留')
                    require(all(str(old_dest) not in txt for txt in kept_drop_texts), '保留覆盖仍引用')
                    matched_drops = [Path(p) for p in drops if Path(p).is_file() and str(old_dest) in Path(p).read_text()]
                    require(matched_drops, '缺少对应 8989 覆盖配置，保留待核对')
                    for md in matched_drops:
                        require(md.parent == preview.OVERLAYS and not md.is_symlink()
                                and drops.index(str(md)) < oldest_kept_idx
                                and md.read_text() == preview.overlay(old_dest), '覆盖配置超出可轮换边界')
                    generated_only(old_dest)
                    for md in matched_drops:
                        jobs[md] = (head_proof, False, False)
                    jobs[old_dest] = (head_proof, True, True)
                except Exception as exc:
                    s.emit(path=str(old_dest), retained='旧 8989 未通过安全核验，跳过', reason=str(exc))

    return {p: (s.fingerprint([pins, proof]), links, hardlinks) for p, (proof, links, hardlinks) in jobs.items()}


@contextmanager
def locks(target):
    if target == 'web':
        paths = [p / 'request.lock' for p in sorted(s.TESTLOOP.iterdir()) if (p / 'receipt.json').is_file()]
        paths.append(s.STATE.parent / 'happy-web-static-publish.lock')
    elif target == '8989':
        paths = preview.locks()
    elif target.endswith('-ota'):
        paths = []
    else:
        paths = [s.DOWNLOADS / target / '.lock']
    with s.locked(paths):
        yield


def collect(args, automatic=False):
    target = args.target
    root = s.STATE / target / 'builds'
    if not root.exists():
        s.emit(path=str(root), retained='无受管候选，历史版本保留', estimatedBytes=0)
        return 0
    with locks(target):
        detail = s.collect(lambda: versions(target, args.request, getattr(args, 'remote', None)),
                           args.apply, automatic, return_details=True)
        if target == '8989' and detail['removedBytes'] > 0 and any(
                Path(p).parent == preview.OVERLAYS for p in detail['paths']):
            preview.ctl('daemon-reload')
        return detail['removedBytes']


def _web_asset_retention_days():
    raw = os.environ.get('DOT_WEB_ASSET_RETENTION_DAYS', '30')
    try:
        days = int(raw)
        if days >= 7:
            return days
    except (TypeError, ValueError):
        pass
    return 30


def assets():
    """Only immutable JS from owned, retired TestLoop stages. Never touch downloads."""
    held, expired, live = set(), {}, {}
    days = _web_asset_retention_days()
    cutoff = time.time() - days * s.DAY
    if not s.TESTLOOP.exists():
        return {}
    for d in sorted(s.TESTLOOP.iterdir()):
        if not d.is_dir() or d.is_symlink():
            continue
        path = d / 'receipt.json'
        if not path.exists():
            continue
        s.private(d)
        r = read(path)
        if r['component'] != 'web':
            continue
        # Follow latest valid web-retry receipt if present.
        retries = sorted([f for f in d.iterdir() if f.is_file() and not f.is_symlink()
                          and re.fullmatch(r'web-retry(?:-\d+)?\.json', f.name)],
                         key=lambda f: int(m.group(1)) if (m := re.search(r'-(\d+)\.json$', f.name)) else 2)
        effective_path = retries[-1] if retries else path
        r_eff = read(effective_path)
        require(not r_eff.get('activeStep') and not r_eff.get('submission')
                and r_eff['status'] not in ('deploying', 'blocked'), '存在待处理发布')
        stage = Path(r_eff['artifact'])
        retired = d / 'retired.json'
        old = False
        if retired.exists():
            pin = read(retired)
            if pin['state'] != 'retired' or not _receipt_hash_matches(d, pin['hash']):
                s.emit(path=str(path), retained='退役记录与回执不一致，跳过 Web 资源回收')
                return {}
            old = (pin.get('scope') == 'web' and pin['at']/1000 < cutoff and
                   stage == d / 'web-artifact' and retired.stat().st_mtime < cutoff)
        else:
            for k in ('target', 'rollbackTarget'):
                held.update(f['path'] for f in (r_eff.get(k) or {}).get('assets', []))
            if (d / 'web-stage-result.json').exists() and r_eff['direction'] == 'forward':
                accepted = read(d / 'web-stage-result.json')
                if accepted['state'] == 'released' and accepted['receiptSHA256'] == sha(effective_path):
                    live.setdefault(r_eff['target']['indexSHA256'], []).append(r_eff)
        manifest = stage / 'manifest.json'
        if not manifest.exists() and retired.exists() and not old:
            continue
        require(stage.resolve(strict=True) == stage and not manifest.is_symlink() and
                sha(manifest) == r_eff['pins']['manifestSHA256'], '历史清单缺失或变化 ' + str(manifest))
        for item in read(manifest):
            name = item['path']
            if not re.fullmatch(r'_expo/static/js/web/[\w.-]+-[0-9a-f]{32}\.js', name):
                continue
            if old:
                expired[name] = item['sha256']
            else:
                held.add(name)
    if not expired:
        s.emit(path=str(s.LIVE / '_expo'), retained=f'无已退役超过 {days} 天的受管 JS')
        return {}
    current = sha(s.LIVE / 'index.html')
    seen = {current}
    for _ in range(2):
        r = one(live[current])
        backup(r)
        current = r['rollbackTarget']['indexSHA256']
        require(current not in seen, 'Web 回退版本重复')
        seen.add(current)
    jobs = {}
    for name in sorted(expired.keys() - held):
        p = s.LIVE / name
        if p.exists() and p.lstat().st_mtime < cutoff:
            require(p.resolve(strict=True) == p and sha(p) == expired[name], '旧 JS 哈希变化')
            jobs[p] = (expired[name], False)
    return jobs


def _latest_accepted_request(target):
    builds = s.STATE / target / 'builds'
    if not builds.exists() or builds.is_symlink() or not builds.is_dir():
        return None
    candidates = []
    for d in builds.iterdir():
        if d.is_symlink() or not d.is_dir():
            continue
        acc = d / 'accepted.json'
        if not acc.is_file() or acc.is_symlink():
            continue
        try:
            data = read(acc)
            at = float(data.get('at', acc.stat().st_mtime))
            candidates.append((at, d.name))
        except Exception:
            continue
    if not candidates:
        return None
    candidates.sort(reverse=True)
    return candidates[0][1]


def _scan_win_versions_in_file(path):
    if not path.is_file() or path.is_symlink():
        return set()
    try:
        text = path.read_bytes().decode('utf-8', errors='ignore')
        return set(WIN_VER_RE.findall(text))
    except OSError:
        return set()


def _scan_win_versions_from_html(html_path, web_root):
    versions_found = set()
    if not html_path.is_file() or html_path.is_symlink():
        return versions_found
    try:
        html_bytes = html_path.read_bytes()
    except OSError:
        return versions_found
    versions_found.update(WIN_VER_RE.findall(html_bytes.decode('utf-8', errors='ignore')))
    for raw in re.findall(rb"""<script\b[^>]*?\ssrc=["']([^"']+)["']""", html_bytes, re.I):
        src = raw.decode('utf-8', errors='ignore')
        if src.startswith('/happy/'):
            rel = src[len('/happy/'):]
            bundle = (web_root / rel)
            try:
                if bundle.resolve(strict=True).is_relative_to(web_root.resolve(strict=True)):
                    versions_found.update(_scan_win_versions_in_file(bundle))
            except OSError:
                pass
    return versions_found


def windows_web_assets(now=None):
    """Rotate unreferenced static Windows download packs under LIVE/assets/windows by live + rollback + keep refs."""
    now = time.time() if now is None else now
    retention = s.failed_retention_seconds()
    win_dir = s.LIVE / 'assets/windows'
    jobs = {}
    skipped = []
    if not win_dir.is_dir() or win_dir.is_symlink():
        return jobs, skipped
    s.identity(win_dir)
    live_root = s.LIVE.resolve(strict=True)
    if not win_dir.resolve(strict=True).is_relative_to(live_root):
        return jobs, skipped

    # Collect all version -> files under assets/windows matching strict download filename contract.
    by_version = {}
    for entry in sorted(win_dir.iterdir()):
        if entry.is_symlink() or not entry.is_file():
            continue
        m = WIN_ASSET_RE.fullmatch(entry.name)
        if not m:
            continue
        ver = m.group(1)
        by_version.setdefault(ver, []).append(entry)
    if not by_version:
        return jobs, skipped

    protected = set()
    # 1. Current repo windowsRelease.json pinned downloads
    try:
        for fname in a.windows_downloads():
            m = WIN_ASSET_RE.fullmatch(fname)
            if m:
                protected.add(m.group(1))
    except Exception:
        pass
    # 2. Live index.html and its referenced JS bundles
    protected.update(_scan_win_versions_from_html(s.LIVE / 'index.html', s.LIVE))
    # 3. Non-retired TestLoop web receipts (target + rollbackTarget + cold-backup index.html)
    if s.TESTLOOP.is_dir():
        for d in sorted(s.TESTLOOP.iterdir()):
            if not d.is_dir() or d.is_symlink() or (d / 'retired.json').exists():
                continue
            rpath = d / 'receipt.json'
            if not rpath.is_file() or rpath.is_symlink():
                continue
            try:
                r = read(rpath)
                if r.get('component') != 'web':
                    continue
                protected.update(_scan_win_versions_from_html(d / 'index.html', s.LIVE))
                retries = sorted(
                    [f for f in d.iterdir() if f.is_file() and not f.is_symlink()
                     and re.fullmatch(r'web-retry(?:-\d+)?\.json', f.name)],
                    key=lambda f: int(mm.group(1)) if (mm := re.search(r'-(\d+)\.json$', f.name)) else 2,
                )
                eff = read(retries[-1]) if retries else r
                for k in ('target', 'rollbackTarget'):
                    for asset in (eff.get(k) or {}).get('assets', []):
                        ap = asset.get('path', '')
                        if ap.endswith('.js'):
                            p = s.LIVE / ap
                            try:
                                if p.resolve(strict=True).is_relative_to(live_root):
                                    protected.update(_scan_win_versions_in_file(p))
                            except OSError:
                                pass
            except Exception:
                # Fail-closed: if an active web receipt cannot be read, abort rotation safely.
                skipped.append({'path': str(win_dir), 'reason': f'无法读取在用 Web 回执 {d.name}，跳过 Windows 静态包回收'})
                return {}, skipped
    # 4. Retained Windows handoffs under DOWNLOADS/windows still holding artifact/
    win_dl = s.DOWNLOADS / 'windows'
    if win_dl.is_dir() and not win_dl.is_symlink():
        for d in sorted(win_dl.iterdir()):
            if not d.is_dir() or d.is_symlink() or d.name == 'current':
                continue
            if not (d / 'artifact').is_dir():
                continue
            rel = d / 'release.json'
            if rel.is_file() and not rel.is_symlink():
                try:
                    sha_val = read(rel).get('sourceSHA', '')
                    if re.fullmatch(r'[a-f0-9]{40}', sha_val):
                        protected.add('0.5.0-win-native+' + sha_val[:12])
                except Exception:
                    pass
    # 5. Always keep newest keep_versions('windows') versions present in assets/windows
    keep = keep_versions('windows')
    ranked = sorted(
        by_version.items(),
        key=lambda item: max(f.lstat().st_mtime for f in item[1]),
        reverse=True,
    )
    for ver, _ in ranked[:keep]:
        protected.add(ver)

    for ver, files in ranked:
        if ver in protected:
            continue
        for f in files:
            try:
                require(f.resolve(strict=True) == f and f.is_relative_to(win_dir), '路径越界')
                age = now - f.lstat().st_mtime
                if age < retention:
                    remain_h = round((retention - age) / 3600.0, 2)
                    skipped.append({'path': str(f), 'reason': f'旧 Windows 静态包未满 24 小时（剩余约 {remain_h}h）'})
                    continue
                proof = s.fingerprint([f.name, ver, sha(f), 'windows-web-asset'])
                jobs[f] = (proof, False, False)
            except Exception as exc:
                skipped.append({'path': str(f), 'reason': str(exc)})
    return jobs, skipped


def compress_retired_8989_manifests(apply=False, now=None):
    """Losslessly gzip retired 8989 manifest.json files (>1 MiB, artifact & fixed dir already gone, >=24h)."""
    now = time.time() if now is None else now
    retention = s.failed_retention_seconds()
    builds = s.STATE / '8989/builds'
    saved_bytes = 0
    estimated_bytes = 0
    compressed_paths = []
    skipped = []
    if not builds.is_dir() or builds.is_symlink():
        return {'reclaimedBytes': 0, 'estimatedBytes': 0, 'paths': [], 'skipped': []}
    live_commit = s._live_8989_commit()
    for d in sorted(builds.iterdir()):
        if not d.is_dir() or d.is_symlink() or os.path.lexists(d / '.keep'):
            continue
        if os.path.lexists(d / 'artifact') or any(builds.glob(d.name + '.unpublished-*')):
            continue
        mf = d / 'manifest.json'
        gz = d / 'manifest.json.gz'
        if not mf.is_file() or mf.is_symlink() or gz.exists():
            continue
        try:
            st = mf.lstat()
            if st.st_size < 1024 * 1024 or st.st_nlink != 1:
                continue
            if now - st.st_mtime < retention:
                continue
            rel = d / 'release.json'
            if rel.is_file() and not rel.is_symlink():
                commit = read(rel).get('sourceSHA', '')
                if commit and (commit == live_commit or (s.FIXED / commit).exists()):
                    continue
            s.private(d)
            s.identity(mf)
            est_saving = int(st.st_size * 0.85)
            estimated_bytes += est_saving
            if not apply:
                compressed_paths.append(str(mf))
                continue
            raw = mf.read_bytes()
            orig_sha = digest(raw)
            packed = gzip.compress(raw, compresslevel=6, mtime=0)
            require(digest(gzip.decompress(packed)) == orig_sha, '压缩回读校验失败')
            tmp = d / f'.manifest.json.gz.{os.getpid()}.{time.time_ns()}.tmp'
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                with os.fdopen(fd, 'wb') as f:
                    f.write(packed)
                    f.flush()
                    os.fsync(f.fileno())
                os.replace(tmp, gz)
            finally:
                if os.path.lexists(tmp):
                    os.unlink(tmp)
            mf.unlink()
            saved_bytes += max(0, st.st_size - gz.stat().st_size)
            compressed_paths.append(str(gz))
        except Exception as exc:
            skipped.append({'path': str(mf), 'reason': str(exc)})
    return {
        'reclaimedBytes': saved_bytes,
        'estimatedBytes': estimated_bytes,
        'paths': compressed_paths,
        'skipped': skipped,
    }


def orphan_8989_releases(now=None):
    """Select unactivated, unreferenced 8989 fixed release dirs (or retired legacy fixed dirs when live-dev is active) after >=24h."""
    now = time.time() if now is None else now
    retention = s.failed_retention_seconds()
    jobs = {}
    skipped = []
    if not s.FIXED.is_dir() or s.FIXED.is_symlink():
        return jobs, skipped
    s.identity(s.FIXED)
    state = preview.state()
    if state.get('ActiveState') != 'active':
        skipped.append({'path': str(s.FIXED), 'reason': '8989 服务未处于 active 状态，跳过孤立目录清理'})
        return jobs, skipped

    live_dev = s._is_8989_live_dev()
    wd = state.get('WorkingDirectory', '')
    m = re.fullmatch(re.escape(str(s.FIXED)) + r'/([a-f0-9]{40})/packages/happy-app', wd)
    if not live_dev and not m:
        skipped.append({'path': str(s.FIXED), 'reason': '8989 在服基线不可验证，跳过孤立目录清理'})
        return jobs, skipped

    drops = state.get('DropInPaths', '').split()
    target_dir = s.STATE / '8989'

    for pending in target_dir.glob('*.pending'):
        if not pending.with_suffix('.json').is_file():
            skipped.append({'path': str(s.FIXED), 'reason': f'存在未完成 8989 切换 {pending.name}'})
            return jobs, skipped

    if live_dev:
        # Live-dev mode serves ~/code/happy directly; retire >=24h legacy fixed copies & their shadowed drop-ins.
        if not drops or Path(drops[-1]).name != LIVE_8989_DROPIN_NAME:
            skipped.append({'path': str(s.FIXED), 'reason': '8989 live-dev drop-in 未处于最高优先级，保留历史固定目录'})
            return jobs, skipped
        live_drop = Path(drops[-1])
        # Track newest receipt/published mtime per commit so recently switched releases still respect >=24h window.
        commit_mtimes = {}
        if target_dir.is_dir():
            for f in target_dir.iterdir():
                if f.is_file() and not f.is_symlink() and f.name.endswith('.json'):
                    try:
                        data = read(f)
                        if isinstance(data, dict):
                            for k in ('sourceSHA', 'restored'):
                                v = data.get(k)
                                if isinstance(v, str) and re.fullmatch(r'[a-f0-9]{40}', v):
                                    commit_mtimes[v] = max(commit_mtimes.get(v, 0.0), f.lstat().st_mtime)
                    except Exception:
                        pass
        for dest in sorted(s.FIXED.iterdir()):
            if dest.is_symlink() or not dest.is_dir() or not re.fullmatch(r'[a-f0-9]{40}', dest.name):
                continue
            try:
                _verify_8989_fixed_dir(dest)
                generated_only(dest)
                age_ref = max(
                    dest.lstat().st_mtime,
                    (dest / 'fixed-entry.sha256').lstat().st_mtime,
                    commit_mtimes.get(dest.name, 0.0),
                )
                if now - age_ref < retention:
                    remain_h = round((retention - (now - age_ref)) / 3600.0, 2)
                    skipped.append({'path': str(dest), 'reason': f'历史固定 8989 副本未满 24 小时（剩余约 {remain_h}h）'})
                    continue
                git('merge-base', '--is-ancestor', dest.name, 'fork/main')
                matched_drops = []
                if preview.OVERLAYS.is_dir():
                    expected_overlay = preview.overlay(dest)
                    for conf in sorted(preview.OVERLAYS.glob('*.conf')):
                        if conf.is_symlink() or not conf.is_file():
                            continue
                        if conf == live_drop or conf.name == LIVE_8989_DROPIN_NAME:
                            continue
                        if conf.read_text(errors='ignore') == expected_overlay:
                            matched_drops.append(conf)
                proof = s.fingerprint([dest.name, 'live-dev-retire-fixed', sha(dest / 'fixed-entry.sha256')])
                for md in matched_drops:
                    jobs[md] = (proof, False, False, False)
                jobs[dest] = (proof, True, True, False)
            except Exception as exc:
                skipped.append({'path': str(dest), 'reason': f'历史固定 8989 副本未通过安全核验，保留：{exc}'})
        return jobs, skipped

    live_commit = m.group(1)
    drop_texts = [Path(p).read_text(errors='ignore') for p in drops if Path(p).is_file() and not Path(p).is_symlink()]
    if preview.OVERLAYS.is_dir():
        for conf in preview.OVERLAYS.glob('*.conf'):
            if conf.is_file() and not conf.is_symlink():
                drop_texts.append(conf.read_text(errors='ignore'))
    referenced = {live_commit}
    if target_dir.is_dir():
        for f in target_dir.iterdir():
            if f.is_file() and not f.is_symlink() and (f.name.endswith('.json') or f.name.endswith('.pending')):
                try:
                    data = read(f)
                    if isinstance(data, dict):
                        for k in ('old', 'restored', 'sourceSHA'):
                            v = data.get(k)
                            if isinstance(v, str) and re.fullmatch(r'[a-f0-9]{40}', v):
                                referenced.add(v)
                except Exception:
                    pass
    builds_dir = target_dir / 'builds'
    if builds_dir.is_dir():
        for b in builds_dir.iterdir():
            if b.is_dir() and not b.is_symlink() and ((b / 'published.json').exists() or (b / 'accepted.json').exists()):
                try:
                    pub = read(b / 'published.json') if (b / 'published.json').is_file() else read(b / 'accepted.json')
                    sha_val = pub.get('sourceSHA') or (pub.get('proof') or {}).get('sourceSHA')
                    if isinstance(sha_val, str) and re.fullmatch(r'[a-f0-9]{40}', sha_val):
                        referenced.add(sha_val)
                except Exception:
                    pass
    for dest in sorted(s.FIXED.iterdir()):
        if dest.is_symlink() or not dest.is_dir() or not re.fullmatch(r'[a-f0-9]{40}', dest.name):
            continue
        if dest.name in referenced:
            continue
        if any(str(dest) in txt or dest.name in txt for txt in drop_texts):
            continue
        try:
            _verify_8989_fixed_dir(dest)
            generated_only(dest)
            age_ref = max(dest.lstat().st_mtime, (dest / 'fixed-entry.sha256').lstat().st_mtime)
            if now - age_ref < retention:
                remain_h = round((retention - (now - age_ref)) / 3600.0, 2)
                skipped.append({'path': str(dest), 'reason': f'未激活 8989 孤立副本未满 24 小时（剩余约 {remain_h}h）'})
                continue
            git('merge-base', '--is-ancestor', dest.name, live_commit)
            proof = s.fingerprint([dest.name, live_commit, sha(dest / 'fixed-entry.sha256'), 'orphan-8989'])
            jobs[dest] = (proof, True, True, False)
        except Exception as exc:
            skipped.append({'path': str(dest), 'reason': f'未激活 8989 副本未通过安全核验，保留：{exc}'})
    return jobs, skipped



def sealed_build(out, target, seal):
    """Prove a managed output can be reproduced without depending on its acceptance."""
    s.private(out)
    require(not os.path.lexists(out / '.keep'), '标记保留')
    for name in ('release.json', 'manifest.json', 'source-sha'):
        s.identity(out / name)
    meta = read(out / 'release.json')
    commit = meta['sourceSHA']
    require(re.fullmatch('[0-9a-f]{40}', commit) and meta['target'] == target and
            sha(out / 'release.json') == seal and sha(out / 'manifest.json') == meta['manifestSHA256']
            and (out / 'source-sha').read_text().strip() == commit and lock_digest(commit) == meta['lock'],
            '构建封存信息不符')
    git('merge-base', '--is-ancestor', commit, 'fork/main')
    if target == 'windows':
        require(re.fullmatch('[0-9a-f]{40}', meta['testloop']), '缺少 TestLoop 版本')
        git('merge-base', '--is-ancestor', meta['testloop'], 'origin/main', cwd=PEER)
    return meta


def ota_history(target, keep):
    # Use the release profile and personal project. Never install dependencies in a sweep.
    from main import APP, environment
    from artifacts import PROJECT, RUNTIME
    platform = target.split('-')[0]
    branch = 'preview-prophet' if platform == 'ios' else 'android-internal'
    env = environment(target, git('rev-parse', 'HEAD'))
    env['PATH'] = str(s.HOME/'.local/share/pnpm') + os.pathsep + env['PATH']
    def eas(*cmd):
        return output('eas', *cmd, cwd=APP, env=env, timeout=40, stderr=subprocess.PIPE)
    require(PROJECT in eas('project:info'), 'OTA 项目不符')
    page = json.loads(eas('update:list', '--branch', branch, '--platform', platform, '--limit', '50', '--json'))
    require(page['name'] == branch, 'OTA 分支变化')
    groups = [x['group'] for x in page['currentPage'] if x['branch'] == branch and
              not x['isRollBackToEmbedded'] and x['runtimeVersion'] == RUNTIME and platform in x['platforms']]
    require(len(set(groups[:keep])) == keep and groups[0] == page['currentPage'][0]['group'], 'OTA 恢复点不足')
    return groups


def accepted_web_copy(path, rec, pub, now):
    """Only the extra build export can expire early. Stage and rollback stay with TestLoop."""
    result = path.parent / 'web-stage-result.json'
    if not result.is_file() or os.path.lexists(path.parent / '.keep'):
        return False
    s.identity(result)
    proof = read(result)
    return (rec.get('storageVersion') == 1 and rec.get('direction') == 'forward'
            and rec.get('status') == 'deployed_pending_acceptance'
            and not any(rec.get(key) for key in ('activeStep', 'submission', 'webRecovery', 'retryReceiptIssue'))
            and rec.get('artifact') == str(path.parent / 'web-artifact')
            and rec['readback']['indexSHA256'] == rec['target']['indexSHA256']
            and rec['readback']['sourceSHA'] == pub['sourceSHA'] == proof.get('sourceSHA')
            and proof.get('state') == 'released' and proof.get('id') == pub['request']
            and proof.get('receiptSHA256') == pub['receipt'] == sha(path)
            and now - result.stat().st_mtime >= 3600)


def accepted_8989_copy(out, pub):
    accepted = out/'accepted.json'
    if not os.path.lexists(accepted):
        return False
    s.identity(accepted)
    record = read(accepted)
    proof = record['proof']
    require(record['published'] == sha(out/'published.json') and
            all(proof[k] == pub[k] for k in ('target', 'request', 'sourceSHA', 'seal')) and
            proof['status'] == 'passed' and proof['rollbackVerified'] is True and
            not proof.get('simulation') and isinstance(proof['checks'], list) and proof['checks'],
            '8989 验收与原始发布不符')
    return True


def retired_web_copy(out, now):
    """Legacy exports can lack published.json. Bind both TestLoop seals without rewriting them."""
    path = receipt('web', out.name)
    root = s.private(path.parent)
    marker = root/'retired.json'
    status = out/'build-status.json'
    for file in (path, marker, status):
        s.identity(file)
    rec, retired, build = read(path), read(marker), read(status)
    require(not os.path.lexists(out/'accepted.json') and not list(root.glob('web-retry*.json'))
            and not list(out.parent.parent.glob(out.name + '.*pending'))
            and now - max(marker.stat().st_mtime, status.stat().st_mtime, build['finishedAt']) >= s.DAY
            and build['state'] == 'built' and build['target'] == 'web' and build.get('request') in (None, out.name),
            'Web 构建归属或退役保留期未确认')
    meta = sealed_build(out, 'web', build['seal'])
    artifact = out/'artifact'
    require(retired['state'] == 'retired' and retired['scope'] == 'web' and not retired.get('pending')
            and retired['id'] == rec['requestId'] == out.name and retired['hash'] == sha(path)
            and str(root/'web-artifact/artifact') in retired['paths'] and rec['component'] == 'web'
            and rec['pins']['manifestSHA256'] == meta['manifestSHA256']
            and rec['target']['sourceSHA'] == meta['sourceSHA'] == build['sourceSHA']
            and accepted_web_copy(path, rec, dict(sourceSHA=meta['sourceSHA'], request=out.name,
                                                 receipt=retired['hash']), now)
            and s.identity(artifact) == meta['artifactIdentity']
            and artifact_matches(artifact, 'web', out/'manifest.json'), '退役 Web 构建或验收凭据不符')
    return s.fingerprint([sha(status), sha(marker), sha(path), sha(root/'web-stage-result.json')]), False


def redundant(target, now, skipped, request=None):
    """Only disposable copies. Installed software has its own verified rollback chain."""
    root = s.STATE / target / 'builds'
    jobs = {}
    remote = None
    if target.endswith('-ota') and sum(1 for _ in root.glob('*/artifact')) <= keep_versions(target):
        return jobs
    for entry in sorted(root.iterdir()):
        # Older interrupted attempts were moved aside as a bare tree. Only
        # recognize an exact duplicate of a separately sealed, published retry.
        aside = target == '8989' and re.fullmatch(r'(quick-8989-[a-f0-9]{12})\.unpublished-([1-9]\d*)', entry.name)
        out = root / aside[1] if aside else entry
        if request is not None and out.name != request:
            continue
        artifact = entry if aside else out / 'artifact'
        if not aside and (not artifact.is_dir() or out.is_symlink()):
            continue
        try:
            if not aside and not (out / 'published.json').is_file():
                if target == 'web' and not os.path.lexists(out/'published.json') and (s.TESTLOOP/out.name/'retired.json').exists():
                    jobs[artifact] = retired_web_copy(out, now)
                continue
            if aside:
                require(s.private(entry).stat().st_ino == int(aside[2]) and not os.path.lexists(entry/'.keep'),
                        '未发布目录身份不符或标记保留')
                require(now - max(entry.stat().st_ctime, entry.stat().st_mtime) >= s.failed_retention_seconds(),
                        '未发布副本保留至少 24 小时')
            s.identity(out / 'published.json')
            pub = read(out / 'published.json')
            retry = target == 'web' and re.fullmatch(re.escape(out.name) + '-r[0-9]+', pub['request'])
            require(pub['target'] == target and (pub['request'] == out.name or retry), '发布归属不符')
            path = receipt(target, pub['request'])
            s.identity(path)
            rec = read(path)
            seal = pub['seal']
            if retry and not seal:
                require(rec['target']['indexSHA256'] == pub['indexSHA256'], 'Web 重试首页不符')
                seal = sha(out/'release.json')
            age = now - max(path.stat().st_mtime, (out/'published.json').stat().st_mtime)
            if target == 'web':
                require(not os.path.lexists(path.parent / '.keep'), '发布请求标记保留')
            accepted = target == '8989' and not aside and accepted_8989_copy(out, pub)
            require(target.endswith('-ota') or age >= s.DAY or accepted or
                    (target == 'web' and age >= 3600 and accepted_web_copy(path, rec, pub, now)),
                    '发布后保留 24 小时，已验收 Web 构建副本至少保留 1 小时' if target == 'web' else '发布后保留 24 小时')
            meta = sealed_build(out, target, seal)
            commit = meta['sourceSHA']
            require(commit == pub['sourceSHA'], '发布源码不符')
            if target.endswith('-ota'):
                after = rec['after']
                require(rec['seal'] == seal and after['gitCommitHash'] == commit and
                        (pub.get('receipt') == sha(path) or
                         (pub.get('group') == after['group'] and pub.get('updateId') == after['id'])),
                        'OTA 交付回执不符')
                if remote is None:
                    remote = []
                    remote = ota_history(target, keep_versions(target))
                require(after['group'] in remote[keep_versions(target):] and
                        after['group'] not in remote[:keep_versions(target)], 'OTA 在服、回退组或远端未核实')
            else:
                require(pub['receipt'] == sha(path), '回执变化')
                if target == 'web':
                    require(rec['component'] == target and rec['requestId'] == pub['request'] and
                            rec['status'] in ('deployed_pending_acceptance', 'rolled_back') and
                            not rec.get('activeStep') and rec['pins']['manifestSHA256'] == meta['manifestSHA256']
                            and rec['target']['sourceSHA'] == commit, 'Web 发布未确认')
                else:
                    require(rec['seal'] == seal, '交付不符')
                    dest = deployed(target, out.name, commit)
                    if dest.exists():
                        require(s.identity(dest) == pub['installed'] and
                                inventory(dest, target == '8989') == read(out/'manifest.json'), '交付副本变化')
                    elif target == '8989':
                        if s._is_8989_live_dev():
                            require(not os.path.lexists(rec['drop']), '8989 旧覆盖配置仍存在')
                            git('merge-base', '--is-ancestor', commit, 'fork/main')
                        else:
                            live = s._live_8989_commit()
                            require(live and commit != live and not os.path.lexists(rec['drop']), '在服路径不明或覆盖仍引用')
                            git('merge-base', '--is-ancestor', commit, live)
                    else:
                        require((dest.parent.parent/'current').resolve(strict=True) != dest.parent and
                                sha(dest.parent/'release.json') == seal, '交付路径不明')
            if target == '8989':
                if aside:
                    require(out.name == 'quick-8989-' + commit[:12] and s.identity(entry) != pub['installed']
                            and s.identity(entry) != meta['artifactIdentity'], '未发布副本归属不符')
                require(not any(not p.with_suffix('.json').is_file() for p in path.parent.glob('*.pending')),
                        '8989 切换未完成')
                require(not any(str(artifact) in p.read_text() for p in preview.OVERLAYS.glob('*.conf')),
                        '8989 覆盖配置仍引用构建副本')
                generated_only(artifact)
            require((aside or 'artifactIdentity' not in meta and target.endswith('-ota') or
                     s.identity(artifact) == meta.get('artifactIdentity')) and
                    inventory(artifact, target == '8989') == sorted(read(out / 'manifest.json'), key=lambda row: row['path']), '构建内容变化')
            pins = [seal, sha(path), sha(out/'published.json')]
            if accepted:
                pins.append(sha(out/'accepted.json'))
            jobs[artifact] = (s.fingerprint(pins), target == '8989', target == '8989')
        except Exception as exc:
            skipped.append(dict(category='copies:'+target, path=str(artifact), reason=str(exc)))
    return jobs


def collect_8989_copies(request, approval):
    """Never include a fixed runtime, drop-in, backup or another target."""
    directory('8989', request)
    base = s.STATE.parent/'dot-quick-releases'
    with s.locked([base/'publish.lock', base/'quick-release.lock', s.STATE/'8989/release.lock']), locks('8989'):
        def plan():
            skipped = []
            jobs = redundant('8989', time.time(), skipped, request)
            for item in skipped:
                s.emit(**item)
            return jobs
        return s.collect(plan, approval)


def maintain(apply=False, now=None):
    if apply and s.STATE.is_dir():
        try:
            with s.locked([s.STATE/'maintenance.lock'], create=True):
                return _maintain(apply, now)
        except BlockingIOError:
            return dict(skipped=[dict(category='maintenance', reason='已有维护批次')], reclaimedBytes=0)
    return _maintain(apply, now)


def _maintain(apply=False, now=None):
    """Fault-isolated cross-target maintenance sweep. Never lets one target block others."""
    now = time.time() if now is None else now
    before_free = s.free()
    summary = {
        'mode': 'apply' if apply else 'preview',
        'at': now,
        'reclaimedBytes': 0,
        'estimatedReclaimableBytes': 0,
        'reclaimedByCategory': {},
        'estimatedByCategory': {},
        'removedPaths': {},
        'skipped': [],
        'lowSpace': None,
    }
    release_targets = ('web', '8989', 'windows', 'android', 'ios', 'testflight')
    quick = s.STATE.parent/'dot-quick-releases/quick-release.lock'
    for target in release_targets:
        cat = 'release:' + target
        summary['reclaimedByCategory'][cat] = 0
        summary['estimatedByCategory'][cat] = 0
        installed = target in ('8989', 'windows')
        if not (s.STATE / target / 'builds').is_dir():
            continue
        if target == '8989':
            if s._is_8989_live_dev():
                summary['skipped'].append(dict(category=cat, reason='8989 已运行在 live-dev 模式，旧固定副本由 orphan-8989 按 24h 窗口核验回收'))
                continue
            if s.FIXED.is_dir() and len(list(s.FIXED.iterdir())) <= keep_versions(target):
                summary['skipped'].append(dict(category=cat, reason='未超过 8989 保留上限'))
                continue
        req = _latest_accepted_request(target)
        if target == 'web' and req:
            try:
                rec = read(receipt('web', req))
                live_index = s.LIVE / 'index.html'
                if live_index.is_file() and sha(live_index) != rec['target']['indexSHA256']:
                    summary['skipped'].append(dict(category=cat, request=req, reason='已有更新的 Web 在服发布，跳过旧已验收记录复查'))
                    continue
            except Exception:
                pass
        if installed:
            try:
                if target == 'windows':
                    req = str((s.DOWNLOADS/'windows/current').readlink())
                else:
                    live = s._live_8989_commit()
                    req = one(f.parent.name for f in (s.STATE/target/'builds').glob('*/published.json')
                              if read(f)['sourceSHA'] == live)
            except Exception as exc:
                summary['skipped'].append(dict(category=cat, reason='在服发布无法定位 '+str(exc)))
                continue
        if not req:
            summary['skipped'].append({'category': cat, 'reason': '无已验收受管发布'})
            continue
        lock_file = s.STATE / target / 'release.lock'
        if not lock_file.exists():
            summary['skipped'].append({'category': cat, 'request': req, 'reason': '缺少受管发布锁'})
            continue
        try:
            with s.locked(([quick] if quick.exists() else []) + [lock_file]), locks(target):
                detail = s.collect(lambda t=target, q=req: versions(t, q, None, installed, now),
                                   automatic=apply, return_details=True)
                summary['reclaimedByCategory'][cat] = detail['removedBytes']
                summary['estimatedByCategory'][cat] = detail['estimatedBytes']
                summary['reclaimedBytes'] += detail['removedBytes']
                summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
                if detail['paths']:
                    summary['removedPaths'][cat] = detail['paths']
                    if target == '8989' and apply and detail['removedBytes'] > 0 and any(
                            Path(p).parent == preview.OVERLAYS for p in detail['paths']):
                        preview.ctl('daemon-reload')
                if detail['estimatedBytes'] == 0:
                    summary['skipped'].append({'category': cat, 'request': req, 'reason': '零可回收候选'})
        except BlockingIOError:
            summary['skipped'].append({'category': cat, 'request': req, 'reason': '发布锁被占用'})
        except Exception as exc:
            summary['skipped'].append({'category': cat, 'request': req, 'reason': str(exc)})

    for target in ('web', 'windows', 'android-ota', 'ios-ota', '8989'):
        cat = 'copies:' + target
        lock_file = s.STATE / target / 'release.lock'
        if not lock_file.exists():
            continue
        try:
            with s.locked(([quick] if quick.exists() else []) + [lock_file]), locks(target):
                seen = []
                def plan():
                    seen.clear()
                    return redundant(target, now, seen)
                detail = s.collect(plan, automatic=apply, return_details=True)
                summary['skipped'].extend(seen)
                summary['reclaimedByCategory'][cat] = detail['removedBytes']
                summary['estimatedByCategory'][cat] = detail['estimatedBytes']
                summary['reclaimedBytes'] += detail['removedBytes']
                summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
                summary['removedPaths'][cat] = detail['paths']
        except Exception as exc:
            summary['skipped'].append(dict(category=cat, reason=str(exc)))

    # Confirmed failures release artifacts immediately. Ambiguous exits retain their grace.
    cat = 'failed-builds'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    for target in release_targets + ('android-ota', 'ios-ota'):
        if not (s.STATE / target / 'builds').is_dir():
            continue
        lock_file = s.STATE / target / 'release.lock'
        try:
            with s.locked([p for p in (quick, lock_file) if p.exists()]), (
                    locks(target) if target == 'web' and s.TESTLOOP.exists() else nullcontext()):
                jobs, skipped_builds = s.failed_builds([target], now=now, record_interrupted=apply, quick_locked=quick.exists())
                for item in skipped_builds:
                    summary['skipped'].append({'category': cat, **item})
                for build_path in sorted(jobs):
                    try:
                        detail = s.collect(
                            lambda bp=build_path: {k: v for k, v in s.failed_builds([target], now=now, record_interrupted=False, only=bp, quick_locked=quick.exists())[0].items() if k == bp},
                            automatic=apply,
                            return_details=True,
                        )
                        summary['reclaimedByCategory'][cat] += detail['removedBytes']
                        summary['estimatedByCategory'][cat] += detail['estimatedBytes']
                        summary['reclaimedBytes'] += detail['removedBytes']
                        summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
                        if detail['paths']:
                            summary['removedPaths'].setdefault(cat, []).extend(detail['paths'])
                            if apply:
                                for p in detail['paths']:
                                    if Path(p).name == 'artifact':
                                        s.record_build_status(Path(p).parent, artifactCleanedAt=now)
                    except Exception as exc:
                        summary['skipped'].append({'category': cat, 'path': str(build_path), 'reason': str(exc)})
        except BlockingIOError:
            summary['skipped'].append(dict(category=cat, target=target, reason='发布锁被占用'))
        except Exception as exc:
            summary['skipped'].append(dict(category=cat, target=target, reason=str(exc)))

    # Unactivated orphan 8989 fixed release copies left by rolled-back switches (>=24h), fault-isolated per dir
    cat = 'orphan-8989'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        lock_file = s.STATE / '8989/release.lock'
        lock_list = [p for p in (quick, lock_file) if p.exists()]
        with s.locked(lock_list), locks('8989'):
            orphan_jobs, skipped_orphans = orphan_8989_releases(now=now)
            for item in skipped_orphans:
                summary['skipped'].append({'category': cat, **item})
            # Group matching drop-ins together with their fixed dir so drop-in removal and dir removal stay atomic.
            grouped_orphans = {}
            for p_item, spec in orphan_jobs.items():
                grouped_orphans.setdefault(spec[0], []).append(p_item)
            removed_overlay = False
            for proof_key in sorted(grouped_orphans):
                group_paths = set(grouped_orphans[proof_key])
                try:
                    detail = s.collect(
                        lambda gp=group_paths: {k: v for k, v in orphan_8989_releases(now=now)[0].items() if k in gp},
                        automatic=apply,
                        return_details=True,
                    )
                    summary['reclaimedByCategory'][cat] += detail['removedBytes']
                    summary['estimatedByCategory'][cat] += detail['estimatedBytes']
                    summary['reclaimedBytes'] += detail['removedBytes']
                    summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
                    if detail['paths']:
                        summary['removedPaths'].setdefault(cat, []).extend(detail['paths'])
                        if apply and detail['removedBytes'] > 0 and any(Path(x).parent == preview.OVERLAYS for x in detail['paths']):
                            removed_overlay = True
                except Exception as exc:
                    summary['skipped'].append({'category': cat, 'path': ','.join(str(x) for x in sorted(group_paths)), 'reason': str(exc)})
            if removed_overlay:
                preview.ctl('daemon-reload')
    except BlockingIOError:
        summary['skipped'].append({'category': cat, 'reason': '8989 发布锁被占用'})
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    # E2E disposable outputs
    cat = 'e2e'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        held = []
        def test_plan():
            held.clear()
            return s.tests(skipped=held)
        detail = s.collect(test_plan, automatic=apply, return_details=True)
        summary['skipped'].extend(held)
        summary['reclaimedByCategory'][cat] = detail['removedBytes']
        summary['estimatedByCategory'][cat] = detail['estimatedBytes']
        summary['reclaimedBytes'] += detail['removedBytes']
        summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
        if detail['paths']:
            summary['removedPaths'][cat] = detail['paths']
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    # Web immutable JS assets (>30d retired)
    cat = 'web-assets'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        with locks('web'):
            detail = s.collect(assets, automatic=apply, return_details=True)
            summary['reclaimedByCategory'][cat] = detail['removedBytes']
            summary['estimatedByCategory'][cat] = detail['estimatedBytes']
            summary['reclaimedBytes'] += detail['removedBytes']
            summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
            if detail['paths']:
                summary['removedPaths'][cat] = detail['paths']
    except BlockingIOError:
        summary['skipped'].append({'category': cat, 'reason': 'Web 发布锁被占用'})
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    # Static Windows download packs under LIVE/assets/windows (referenced + newest keep protected)
    cat = 'windows-web-assets'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        with locks('web'):
            win_jobs, win_skipped = windows_web_assets(now=now)
            for item in win_skipped:
                summary['skipped'].append({'category': cat, **item})
            if win_jobs:
                detail = s.collect(lambda: windows_web_assets(now=now)[0], automatic=apply, return_details=True)
                summary['reclaimedByCategory'][cat] = detail['removedBytes']
                summary['estimatedByCategory'][cat] = detail['estimatedBytes']
                summary['reclaimedBytes'] += detail['removedBytes']
                summary['estimatedReclaimableBytes'] += detail['estimatedBytes']
                if detail['paths']:
                    summary['removedPaths'][cat] = detail['paths']
            elif not win_skipped:
                summary['skipped'].append({'category': cat, 'reason': '无过期未引用 Windows 静态下载包'})
    except BlockingIOError:
        summary['skipped'].append({'category': cat, 'reason': 'Web 发布锁被占用'})
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    # Lossless gzip compression of retired 8989 build manifests (>1 MiB, >=24h)
    cat = '8989-manifests'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        lock_file = s.STATE / '8989/release.lock'
        lock_list = [p for p in (quick, lock_file) if p.exists()]
        with s.locked(lock_list):
            res = compress_retired_8989_manifests(apply=apply, now=now)
            summary['reclaimedByCategory'][cat] = res['reclaimedBytes']
            summary['estimatedByCategory'][cat] = res['estimatedBytes']
            summary['reclaimedBytes'] += res['reclaimedBytes']
            summary['estimatedReclaimableBytes'] += res['estimatedBytes']
            if res['paths']:
                summary['removedPaths'][cat] = res['paths']
            for item in res['skipped']:
                summary['skipped'].append({'category': cat, **item})
    except BlockingIOError:
        summary['skipped'].append({'category': cat, 'reason': '8989 发布锁被占用'})
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    # Disposable test containers (>7d exited code 0)
    cat = 'containers'
    summary['reclaimedByCategory'][cat] = 0
    summary['estimatedByCategory'][cat] = 0
    try:
        # Capture container selection safely without altering existing containers() contract
        label = 'com.prophetw.happy.disposable'
        ids = s.output('docker', 'ps', '-aq', '--no-trunc', '--filter', 'label=' + label + '=e2e-v1').split()
        if not ids:
            summary['skipped'].append({'category': cat, 'reason': '无一次性测试容器'})
        else:
            from io import StringIO
            from contextlib import redirect_stdout
            buf = StringIO()
            with redirect_stdout(buf):
                s.containers(None)
            lines = [json.loads(l) for l in buf.getvalue().splitlines() if l.strip()]
            plan_row = next((x for x in reversed(lines) if 'plan' in x), {})
            chosen = plan_row.get('containers') or {}
            est = int(plan_row.get('estimatedWritableBytes') or 0)
            summary['estimatedByCategory'][cat] = est
            summary['estimatedReclaimableBytes'] += est
            if chosen and apply:
                s.containers(plan_row['plan'])
                summary['removedPaths'][cat] = list(chosen.keys())
            elif not chosen:
                summary['skipped'].append({'category': cat, 'reason': '无满 7 天且正常退出的测试容器'})
    except Exception as exc:
        summary['skipped'].append({'category': cat, 'reason': str(exc)})

    try:
        sizes = s.du([Path(x) for x in dict.fromkeys(i['path'] for i in summary['skipped'] if i.get('path'))])
    except Exception as exc:
        sizes = {}
        summary['skipped'].append(dict(category='measurement', reason=str(exc)))
    for item in summary['skipped']:
        if item.get('path'):
            item['allocatedBytes'] = sizes.get(Path(item['path']))
    after_free = s.free()
    summary['freeBeforeBytes'] = before_free
    summary['freeAfterBytes'] = after_free
    summary['freeDeltaBytes'] = after_free - before_free
    summary['lowSpace'] = s.low_space_status(after_free)
    return summary


def matches(path, record, current, commit=None):
    """Restarts and EAS republishes issue a new identity even for the same source."""
    if record['after'] == current:
        return True
    for marker in path.parent.glob('*.rollback.json'):
        restored = read(marker)
        if restored['after'] != current:
            continue
        original = marker.with_name(marker.name.removesuffix('.rollback.json') + '.json')
        if restored.get('receipt') != sha(original):
            continue
        child = read(original)
        if child['seal'] != restored['seal']:
            continue
        if 'old' in record:
            return child['old'] == restored['restored'] == commit
        return child['before'] == record['after'] and current['gitCommitHash'] == record['after']['gitCommitHash']
    return False
