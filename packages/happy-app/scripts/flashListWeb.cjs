const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { patchSource } = require('../../../patches/fix-flash-list-web-inversion.cjs');
const { patchControllerSource } = require('../../../patches/fix-flash-list-web-autoscroll.cjs');

const files = [
  ['src/recyclerview/utils/measureLayout.web.ts', patchSource],
  ['dist/recyclerview/utils/measureLayout.web.js', patchSource],
  ['src/recyclerview/hooks/useRecyclerViewController.tsx', patchControllerSource],
  ['dist/recyclerview/hooks/useRecyclerViewController.js', patchControllerSource],
];

// Resolve from the app, including when its copy shadows the hoisted dependency.
function prepare(checkOnly = false, app = path.resolve(__dirname, '..')) {
  const root = path.dirname(require.resolve('@shopify/flash-list/package.json', { paths: [app] }));
  const changes = [];
  for (const [relative, patch] of files) {
    const file = path.join(root, relative);
    const input = fs.readFileSync(file, 'utf8');
    const output = patch(input);
    if (input === output) continue;
    if (checkOnly) throw new Error('Missing FlashList Web patch in ' + file);
    changes.push({ file, output });
  }
  for (const { file, output } of changes) {
    // Replace the local link, never write through a hard link to the pnpm store.
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, output, { flag: 'wx' });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  if (changes.length) prepare(true, app);
  return changes.length;
}

// Expo export returns JS artifacts, Metro serves the development bundle as code.
// Match the actual calculations in either form, excluding source maps and props.
function verifyBundle(output) {
  const chunks = output.artifacts
    ? output.artifacts.filter(a => a.type === 'js').map(a => a.source)
    : [output.code ?? output];
  const has = pattern => chunks.some(js => pattern.test(js));
  if (!has(/DOMMatrixReadOnly[\s\S]{0,400}\.m22\s*<\s*0\s*\?\s*\w+\.bottom\s*-\s*\w+\.bottom/)) {
    throw new Error('Missing FlashList Web inverted measurement in JS bundle');
  }
  if (!has(/\.autoscrollToTopThreshold\b[\s\S]{0,180}getAbsoluteLastScrollOffset\(\)[\s\S]{0,180}supportsOffsetCorrection[\s\S]{0,120}<=\s*[\w$]+[\s\S]{0,250}\.scrollTo\(/)) {
    throw new Error('Missing FlashList Web autoscroll correction in JS bundle');
  }
  console.log('[web] Verified FlashList inverted measurement and autoscroll');
}

module.exports = { prepare, verifyBundle };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length === 0) prepare();
  else if (args[0] === '--check') {
    prepare(true);
    if (args.length > 1) verifyBundle({ artifacts: args.slice(1).map(file => ({
      type: 'js', source: fs.readFileSync(file, 'utf8'),
    })) });
  } else throw new Error('Usage: node flashListWeb.cjs [--check [bundle.js ...]]');
}
