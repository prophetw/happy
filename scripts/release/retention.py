"""Retention follows actual transitions. Legacy or unrelated directories never become owned."""
from contextlib import contextmanager
import gzip
import json
import os
from pathlib import Path
import re
import subprocess
import time

from artifacts import require, output, read, sha, digest, one
from main import PEER, git, inventory, write
import preview
import storage as s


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


def point(target, rid):
    out = s.private(directory(target, rid))
    require(not os.path.lexists(out / '.keep'), '发布被标记保留 ' + str(out))
    recorded = read(out / 'published.json')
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
        ('metro-8989', r'node-compile-cache/[\w.-]+/[0-9a-f]+'),
        ('packages/happy-app/.expo', r'README.md|types/router.d.ts|web/cache/production/images/favicon/[\w.-]+/favicon-\d+.png')
    ]:
        cache = root / part
        if cache.exists():
            for f in cache.rglob('*'):
                require(not f.is_symlink() and (f.is_dir() or re.fullmatch(pattern, str(f.relative_to(cache)))),
                        '未知运行材料 ' + str(f))


def versions(target, current, remote=None):
    """Only walk back along verified handoffs. Missing proof is a boundary."""
    jobs = {}
    root = directory(target, current).parent
    accepted = {}
    for d in root.iterdir():
        if d.is_symlink() or not d.is_dir() or not (d / 'accepted.json').is_file():
            s.emit(path=str(d), retained='未验收、失败或未知目录')
            continue
        rec = read(d / 'published.json')
        accepted[d.name] = rec['sourceSHA']
    head = point(target, current)
    out, dest, commit, r, proof = head
    if target == '8989':
        for pending in (s.STATE / target).glob('*.pending'):
            require(pending.with_suffix('.json').is_file(), '未完成的 8989 切换 ' + str(pending))
        state = preview.state()
        require(state['ActiveState'] == 'active' and state['WorkingDirectory'] == str(dest / 'packages/happy-app')
                and state['InvocationID'] == r['after'] and state['DropInPaths'].split()[-1] == r['drop']
                and str(dest / 'launch-8989.py') in state['ExecStart'], '8989 版本变化')
    elif target.endswith('-ota'):
        for pending in (s.STATE / target).glob('*.pending'):
            done = pending.name.removesuffix('.pending').removesuffix('.publish') + '.json'
            require(pending.with_name(done).is_file(), '未完成的 OTA 操作 ' + str(pending))
        require(remote and remote[0] == r['after'], 'OTA 仅在验收远端回读后轮换')
    elif target != 'web':
        require((dest.parent.parent / 'current').readlink() == Path(current), '交付指针变化')
    candidate = out / 'artifact'
    if dest != candidate and os.path.lexists(candidate):
        if target == '8989':
            generated_only(candidate)
        require(s.identity(candidate) == read(out / 'release.json')['artifactIdentity'] and
                inventory(candidate, target == '8989') == read(out / 'manifest.json'), '原构建副本变化')
        jobs[candidate] = (proof, target == '8989')
    if target == 'web':
        return jobs
    seen, chain, pins = set(), set(), []
    while True:
        require(commit not in seen, '恢复链重复版本')
        seen.add(commit)
        pins.append(proof)
        if len(seen) <= 3:
            s.emit(path=str(dest), retained='当前及两个恢复点', sourceSHA=commit)
        else:
            if target == '8989':
                # Only retire a fully shadowed, owned overlay together with its own tree.
                drop = Path(r['drop'])
                require(state['DropInPaths'].split().count(str(drop)) == 1 and
                        all(str(dest) not in Path(p).read_text() for p in state['DropInPaths'].split()
                            if p != str(drop)), '其它覆盖仍引用')
                require(not any(p.name != out.name+'.json' and read(p).get('old') == commit and
                                p.stem not in chain for p in (s.STATE / target).glob('*.json')), '额外回退引用')
                generated_only(dest)
                jobs[drop] = (proof, False)
                jobs[dest] = (proof, True)
            elif target.endswith('-ota'):
                jobs[dest] = (proof, False)
            else:
                require({p.name for p in dest.parent.iterdir()} ==
                        {'source-sha','release.json','manifest.json','artifact','handoff.json'}, '交付包含额外文件')
                for p in dest.parent.parent.iterdir():
                    if p.name == 'current' or p.name in chain or not p.is_dir():
                        continue
                    require(not p.is_symlink() and (read(p / 'handoff.json')['previous'] or {}).get('name') != out.name,
                            '额外交付引用')
                # Keep the handoff receipt and all sealed metadata as delivery evidence.
                jobs[dest] = (proof, False)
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
        if not parent.exists() and len(seen) >= 3:
            break
        prev = point(target, name)
        if target == '8989':
            drops = state['DropInPaths'].split()
            require(drops.index(prev[3]['drop']) + 1 == drops.index(r['drop']) and
                    sha(prev[1] / 'fixed-entry.sha256') == r['rollback'], '8989 回退链不连续')
        elif target.endswith('-ota'):
            require(r['before'] == prev[3]['after'] and (len(seen) > 2 or r['before'] in remote),
                    'OTA 回退组未核实')
        else:
            require(r['previous']['files'] == inventory(prev[1].parent), '交接冷备变化')
        out, dest, commit, r, proof = prev
    return {p: (s.fingerprint([pins, proof]), links) for p, (proof, links) in jobs.items()}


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
        return s.collect(lambda: versions(target, args.request, getattr(args, 'remote', None)),
                         args.apply, automatic)


def assets():
    """Only immutable JS from owned, retired TestLoop stages. Never touch downloads."""
    held, expired, live = set(), {}, {}
    cutoff = time.time() - 400 * s.DAY
    for d in sorted(s.TESTLOOP.iterdir()):
        path = d / 'receipt.json'
        if not path.exists():
            continue
        s.private(d)
        r = read(path)
        if r['component'] != 'web':
            continue
        require(not r.get('activeStep') and not r.get('submission') and not r.get('retryOf')
                and r['status'] not in ('deploying', 'blocked'), '存在待处理发布')
        stage = Path(r['artifact'])
        retired = d / 'retired.json'
        old = False
        if retired.exists():
            pin = read(retired)
            if pin['state'] != 'retired' or pin['hash'] != sha(path):
                s.emit(path=str(path), retained='退役记录与回执不一致，跳过 Web 资源回收')
                return {}
            old = (pin.get('scope') == 'web' and pin['at']/1000 < cutoff and
                   stage == d / 'web-artifact' and retired.stat().st_mtime < cutoff)
        else:
            for k in ('target', 'rollbackTarget'):
                held.update(f['path'] for f in (r.get(k) or {}).get('assets', []))
            if (d / 'web-stage-result.json').exists() and r['direction'] == 'forward':
                accepted = read(d / 'web-stage-result.json')
                if accepted['state'] == 'released' and accepted['receiptSHA256'] == sha(path):
                    live.setdefault(r['target']['indexSHA256'], []).append(r)
        manifest = stage / 'manifest.json'
        if not manifest.exists() and retired.exists() and not old:
            continue
        require(stage.resolve(strict=True) == stage and not manifest.is_symlink() and
                sha(manifest) == r['pins']['manifestSHA256'], '历史清单缺失或变化 ' + str(manifest))
        for item in read(manifest):
            name = item['path']
            if not re.fullmatch(r'_expo/static/js/web/[\w.-]+-[0-9a-f]{32}\.js', name):
                continue
            if old:
                expired[name] = item['sha256']
            else:
                held.add(name)
    if not expired:
        s.emit(path=str(s.LIVE / '_expo'), retained='无已退役超过 400 天的受管 JS')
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
