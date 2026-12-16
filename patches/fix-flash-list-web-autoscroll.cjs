/**
 * FlashList 2.3.x implements maintainVisibleContentPosition in JS when
 * PlatformConfig.supportsOffsetCorrection is false (Web), unconditionally
 * shifting scrollOffset by +diff whenever new items prepend at index 0.
 * Unlike native ScrollView, it ignores autoscrollToTopThreshold, so an inverted
 * chat resting at offset 0 (newest message) gets pushed away from the bottom
 * during bursts and stops following live updates.
 *
 * Honor autoscrollToTopThreshold in the non-native (!supportsOffsetCorrection)
 * branch: stay anchored at offset 0 when current offset <= threshold, and keep
 * exact content-position anchoring whenever the reader has scrolled up into
 * history past the threshold. Native iOS/Android behavior is untouched.
 */
const fs = require('node:fs');
const path = require('node:path');

const TARGET = 'if (PlatformConfig.supportsOffsetCorrection) {';
const MARKER = 'autoscrollToTopThreshold';
const REPLACEMENT = [
    'const _mvcp = recyclerViewManager.props.maintainVisibleContentPosition;',
    'const _autoscrollThreshold = _mvcp ? _mvcp.autoscrollToTopThreshold : undefined;',
    'const _currentScrollOffset = recyclerViewManager.getAbsoluteLastScrollOffset();',
    'if (!PlatformConfig.supportsOffsetCorrection && typeof _autoscrollThreshold === "number" && _currentScrollOffset <= _autoscrollThreshold) {',
    '    if (_currentScrollOffset > 0) {',
    '        if (scrollViewRef.current) {',
    '            scrollViewRef.current.scrollTo(horizontal ? { x: 0, animated: false } : { y: 0, animated: false });',
    '        }',
    '        updateScrollOffsetWithCallback(0, () => {});',
    '    }',
    '} else if (PlatformConfig.supportsOffsetCorrection) {',
].join('\n');

function patchControllerSource(source) {
    const normalized = source.replace(/^[ \t]+/gm, '');
    if (normalized.includes(MARKER)) {
        if (normalized.split(REPLACEMENT.replace(/^[ \t]+/gm, '')).length !== 2 ||
            normalized.split(TARGET).length !== 2) {
            throw new Error('[patch] Partial/unexpected FlashList web autoscroll patch; review fix-flash-list-web-autoscroll.cjs');
        }
        return source;
    }
    if (normalized.split(TARGET).length !== 2) {
        throw new Error('[patch] Unexpected FlashList useRecyclerViewController source; review fix-flash-list-web-autoscroll.cjs');
    }
    const idx = source.indexOf(TARGET);
    const indent = source.slice(0, idx).split('\n').pop();
    const indentedReplacement = REPLACEMENT.replace(/\n/g, `\n${indent}`);
    return source.slice(0, idx) + indentedReplacement + source.slice(idx + TARGET.length);
}

function patchFlashListWebAutoscroll(nodeModulesRoots = [
    path.resolve(__dirname, '..', 'node_modules'),
    path.resolve(__dirname, '..', 'packages/happy-app/node_modules'),
]) {
    const changes = new Map();
    for (const root of nodeModulesRoots) {
        const packageRoot = path.join(root, '@shopify/flash-list');
        if (!fs.existsSync(path.join(packageRoot, 'package.json'))) continue;
        for (const relative of [
            'src/recyclerview/hooks/useRecyclerViewController.tsx',
            'dist/recyclerview/hooks/useRecyclerViewController.js',
        ]) {
            const fullPath = path.join(packageRoot, relative);
            if (!fs.existsSync(fullPath)) continue;
            const file = fs.realpathSync(fullPath);
            const source = fs.readFileSync(file, 'utf8');
            const patched = patchControllerSource(source);
            if (patched !== source) changes.set(file, patched);
        }
    }
    for (const [file, source] of changes) fs.writeFileSync(file, source);
    if (changes.size) console.log(`[patch] Fixed FlashList web autoscrollToTopThreshold (${changes.size} file(s))`);
    return changes.size;
}

module.exports = { patchControllerSource, patchFlashListWebAutoscroll };
if (require.main === module) patchFlashListWebAutoscroll();
