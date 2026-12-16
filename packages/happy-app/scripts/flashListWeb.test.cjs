const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepare, verifyBundle } = require('./flashListWeb.cjs');

const measurement = `const scrollOffsets = getScrollOffsets(childContainerView, parentView);
return {
  x: childRect.left - parentRect.left + scrollOffsets.scrollX,
  y: childRect.top - parentRect.top + scrollOffsets.scrollY,
};`;
const controller = 'if (PlatformConfig.supportsOffsetCorrection) { native(); }';

function install(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'happy-flash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const dep = dir => path.join(dir, 'node_modules/@shopify/flash-list');
  for (const dir of [root, app]) {
    fs.mkdirSync(dep(dir), { recursive: true });
    fs.writeFileSync(path.join(dep(dir), 'package.json'), '{}');
  }
  const files = [
    ['src/recyclerview/utils/measureLayout.web.ts', measurement],
    ['dist/recyclerview/utils/measureLayout.web.js', measurement],
    ['src/recyclerview/hooks/useRecyclerViewController.tsx', controller],
    ['dist/recyclerview/hooks/useRecyclerViewController.js', controller],
  ].map(([name, text]) => {
    const file = path.join(dep(app), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  });
  const shared = path.join(root, 'store');
  fs.linkSync(files[0], shared);
  return { app, files, shared };
}

test('repairs only the resolved dependency after --ignore-scripts, without changing shared hard links', t => {
  const { app, files, shared } = install(t);
  assert.throws(() => prepare(true, app), /Missing FlashList/);
  assert.equal(prepare(false, app), 4);
  assert.equal(prepare(false, app), 0);
  assert.equal(prepare(true, app), 0);
  assert.equal(fs.readFileSync(shared, 'utf8'), measurement);
  const code = files.map(f => fs.readFileSync(f, 'utf8')).join('\n');
  verifyBundle({ code });
  fs.writeFileSync(files[3], fs.readFileSync(files[3], 'utf8').replace('<=', '>='));
  assert.throws(() => prepare(false, app), /Partial/);
});

test('missing controller fails before any file is patched', t => {
  const { app, files } = install(t);
  fs.unlinkSync(files[3]);
  assert.throws(() => prepare(false, app), /ENOENT/);
  assert.equal(fs.readFileSync(files[0], 'utf8'), measurement);
});

test('checks both corrections in exported JS even when the source map and chat props contain markers', () => {
  const measure = 'new DOMMatrixReadOnly(c);y=(s&&s.m22<0?h.bottom-l.bottom:l.top-h.top)+u.scrollY';
  const scroll = 'o=u?u.autoscrollToTopThreshold:void 0,i=t.getAbsoluteLastScrollOffset();if(!P.supportsOffsetCorrection&&i<=o)r.scrollTo(0)';
  const bundle = source => ({ artifacts: [
    { type: 'map', source: measure + scroll },
    { type: 'js', source: 'const props={autoscrollToTopThreshold:200};' + source },
  ] });
  verifyBundle(bundle(measure + scroll));
  assert.throws(() => verifyBundle(bundle(scroll)), /inverted measurement/);
  assert.throws(() => verifyBundle(bundle(measure)), /autoscroll correction/);
  assert.throws(() => verifyBundle(bundle(measure + scroll.replace('<=', '>='))), /autoscroll correction/);
});
