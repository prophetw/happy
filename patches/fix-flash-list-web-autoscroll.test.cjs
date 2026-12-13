const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { patchControllerSource, patchFlashListWebAutoscroll } = require('./fix-flash-list-web-autoscroll.cjs');

const tsxPath = 'src/recyclerview/hooks/useRecyclerViewController.tsx';
const jsPath = 'dist/recyclerview/hooks/useRecyclerViewController.js';

const fixture = `function applyOffsetCorrection(recyclerViewManager, scrollViewRef, scrollAnchorRef, PlatformConfig, horizontal, diff, updateScrollOffsetWithCallback) {
  if (diff !== 0) {
    if (PlatformConfig.supportsOffsetCorrection) {
      scrollAnchorRef.current.scrollBy(diff);
    } else {
      scrollViewRef.current.scrollTo(horizontal ? { x: recyclerViewManager.getAbsoluteLastScrollOffset() + diff, animated: false } : { y: recyclerViewManager.getAbsoluteLastScrollOffset() + diff, animated: false });
    }
  }
}`;

function makeInstallation(t, roots = ['node_modules']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flash-list-autoscroll-patch-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const root of roots) {
        const pkg = path.join(dir, root, '@shopify/flash-list');
        for (const [file, text] of [
            [tsxPath, fixture],
            [jsPath, fixture],
            ['package.json', '{"name":"@shopify/flash-list","version":"2.3.1"}'],
        ]) {
            fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
            fs.writeFileSync(path.join(pkg, file), text);
        }
    }
    return roots.map((r) => path.join(dir, r));
}

test('patches both tsx and js controller files and is idempotent', (t) => {
    const roots = makeInstallation(t, ['node_modules', 'packages/happy-app/node_modules']);
    assert.equal(patchFlashListWebAutoscroll(roots), 4);
    assert.equal(patchFlashListWebAutoscroll(roots), 0);
    for (const root of roots) {
        const pkg = path.join(root, '@shopify/flash-list');
        assert.match(fs.readFileSync(path.join(pkg, tsxPath), 'utf8'), /autoscrollToTopThreshold/);
        assert.match(fs.readFileSync(path.join(pkg, jsPath), 'utf8'), /autoscrollToTopThreshold/);
    }
});

test('rejects drifted or partial upstream source without mutating files', (t) => {
    assert.throws(() => patchControllerSource('function noop() {}'), /Unexpected FlashList/);
    assert.throws(
        () => patchControllerSource(patchControllerSource(fixture).replace('else if (PlatformConfig.supportsOffsetCorrection)', 'else if (false)')),
        /Partial\/unexpected/,
    );
});

test('web honors autoscrollToTopThreshold while preserving history anchoring and native behavior', () => {
    const patched = patchControllerSource(fixture);
    const fn = vm.runInNewContext(`(${patched})`);

    const runCase = ({ supportsOffsetCorrection, offset, threshold, diff }) => {
        const calls = { scrollTo: [], scrollBy: [], updated: [] };
        const manager = {
            props: { maintainVisibleContentPosition: threshold !== undefined ? { autoscrollToTopThreshold: threshold } : {} },
            getAbsoluteLastScrollOffset: () => offset,
        };
        const scrollViewRef = { current: { scrollTo: (p) => calls.scrollTo.push(JSON.parse(JSON.stringify(p))) } };
        const scrollAnchorRef = { current: { scrollBy: (d) => calls.scrollBy.push(d) } };
        fn(manager, scrollViewRef, scrollAnchorRef, { supportsOffsetCorrection }, false, diff, (v) => calls.updated.push(v));
        return calls;
    };

    // Web at bottom (offset 0 <= 200): stays at 0, does NOT push scroll offset away on prepended messages
    const atBottom = runCase({ supportsOffsetCorrection: false, offset: 0, threshold: 200, diff: 120 });
    assert.deepEqual(atBottom.scrollTo, []);
    assert.deepEqual(atBottom.updated, []);

    // Web slightly off bottom (offset 80 <= 200): snaps cleanly to 0 to follow newest
    const nearBottom = runCase({ supportsOffsetCorrection: false, offset: 80, threshold: 200, diff: 120 });
    assert.deepEqual(nearBottom.scrollTo, [{ y: 0, animated: false }]);
    assert.deepEqual(nearBottom.updated, [0]);

    // Web reading history (offset 500 > 200): shifts by +diff so reader is NOT yanked back to bottom
    const readingHistory = runCase({ supportsOffsetCorrection: false, offset: 500, threshold: 200, diff: 120 });
    assert.deepEqual(readingHistory.scrollTo, [{ y: 620, animated: false }]);

    // Native (supportsOffsetCorrection: true): untouched, delegates to scrollAnchorRef.scrollBy(diff)
    const nativeCase = runCase({ supportsOffsetCorrection: true, offset: 0, threshold: 200, diff: 120 });
    assert.deepEqual(nativeCase.scrollBy, [120]);
    assert.deepEqual(nativeCase.scrollTo, []);
});

test('installed @shopify/flash-list files patch cleanly', () => {
    const installedJs = path.join(__dirname, '../node_modules/@shopify/flash-list', jsPath);
    const source = fs.readFileSync(installedJs, 'utf8');
    const patched = patchControllerSource(source);
    assert.match(patched, /autoscrollToTopThreshold/);
});
