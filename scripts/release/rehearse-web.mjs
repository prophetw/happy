// Exercise TestLoop's real backup, copy, readback and rollback with synthetic local evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const [peer, artifact, directory] = process.argv.slice(2);
const { runRelease } = await import(pathToFileURL(join(peer, 'scripts/dot-release.mjs')));
const { prepareWebStage, webStage } = await import(pathToFileURL(join(peer, 'scripts/dot-release-storage.mjs')));
const hash = data => createHash('sha256').update(data).digest('hex');
const live = join(directory, 'fixture');
const config = JSON.parse(readFileSync(join(artifact, 'release.json')));
// The managed publisher verifies ancestry for the isolated rollback exercise too.
assert.match(config.sourceSHA, /^[a-f0-9]{40}$/);
const old = execFileSync('git', ['rev-parse', '--verify', config.sourceSHA + '^1'], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 10000,
}).trim();
const js = '_expo/static/js/web/baseline.js';
const html = '<head><script>window.__HAPPY_CONFIG__={"serverUrl":"https://szsp.suitbim.com.cn:7100/home-relay"};</script></head>' +
    '<script src="/happy/' + js + '"></script>';
writeFileSync(join(directory, 'web.lock'), '', { flag: 'wx' });
process.umask(0o022); // parent remains private, gateway files are world-readable
mkdirSync(join(live, '_expo/static/js/web'), { recursive: true, mode: 0o755 });
writeFileSync(join(live, js), 'window.version={buildCommitSha:"' + old + '"}');
writeFileSync(join(live, 'index.html'), html);
writeFileSync(join(live, 'index.html.gz'), gzipSync(html));
const receipt = { artifact, evidence: join(directory, 'simulation.json'), environment: 'happy-local',
    requestId: 'simulation', requestedSHA: config.sourceSHA };
writeFileSync(receipt.evidence, JSON.stringify({
    status: 'passed', scope: 'happy-web-static-only', environment: receipt.environment,
    sourceSHA: config.sourceSHA, manifestSHA256: config.manifestSHA256,
    checks: ['isolated-browser', 'existing-protocol-storage-worker-compatible'],
    baseline: { sourceSHA: old, indexSHA256: hash(html) }, simulation: true,
}));
const server = createServer((req, res) => {
    res.setHeader("Connection", "close");
    if (!/^\/happy\/[\w./-]*$/.test(req.url) || req.url.includes('..')) return res.writeHead(400).end();
    try { res.end(readFileSync(join(live, req.url.slice(7) || 'index.html'))); }
    catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const settings = { live, url: 'http://127.0.0.1:' + server.address().port + '/happy/',
        lockFile: join(directory, 'web.lock'), checkMount: path => assert.equal(path, live) };
    const sandbox = { state: join(directory, 'testloop'), web: settings };
    const id = receipt.requestId;
    const stage = prepareWebStage(sandbox, id);
    for (const file of ['artifact', 'source-sha', 'manifest.json', 'release.json']) {
        cpSync(join(artifact, file), join(stage, file), { recursive: true });
    }
    const result = await runRelease('deploy', id, {
        ...receipt, component: 'web', artifact: stage, acceptanceScope: 'temporary test'
    }, sandbox);
    assert.equal(result.status, 'deployed_pending_acceptance', result.error ?? result.wait?.reason);
    const manifestEntries = JSON.parse(readFileSync(join(artifact, 'manifest.json')));
    for (const file of manifestEntries) {
        assert.equal(hash(readFileSync(join(live, file.path))), file.sha256);
    }
    const hasWinManifest = manifestEntries.some(f => f.path === 'assets/windows/release.json');
    const plan = await webStage(sandbox, id);
    const accepted = await webStage(sandbox, id, plan.fingerprint);
    assert.equal(accepted.state, 'released');
    assert.equal(accepted.removed, plan.files);
    assert.equal((await runRelease('rollback', id, undefined, sandbox)).status, 'rolled_back');
    assert.equal(readFileSync(join(live, 'index.html'), 'utf8'), html);
    if (hasWinManifest) {
        assert.equal(existsSync(join(live, 'assets/windows/release.json')), false, 'rollback must remove newly added release.json');
    }
    console.log('TestLoop temporary Web publish, acceptance, cleanup and rollback verified (synthetic baseline, no browser)');
} finally {
    server.close();
}
