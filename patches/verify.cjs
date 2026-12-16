// Reviewed outputs of scripts/postinstall.cjs for the locked dependency versions.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const expected = require('./expected.json');

function verify(scope, root = path.dirname(__dirname)) {
  if (!['app', 'relay', 'all'].includes(scope)) throw Error('Expected app, relay or all');
  for (const [name, {version, files}] of Object.entries(expected)) {
    const relay = name === 'pglite-prisma-adapter';
    if (scope !== 'all' && relay !== (scope === 'relay')) continue;
    const workspace = path.join(root, 'packages', relay ? 'happy-server' : 'happy-app');
    const roots = [workspace, root].map(dir => path.join(dir, 'node_modules', name))
      .filter(dir => fs.existsSync(dir));
    if (!roots.length) throw Error('Missing ' + name);
    if (name === '@react-native/virtualized-lists') {
      const rn = require.resolve('react-native/package.json', {paths: [workspace]});
      roots.push(path.dirname(require.resolve(name + '/package.json', {paths: [path.dirname(rn)]})));
    }
    for (const dir of new Set(roots.map(p => fs.realpathSync(p)))) {
      if (!dir.startsWith(fs.realpathSync(root) + path.sep) ||
          JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).version !== version)
        throw Error('Unexpected dependency location or version ' + dir);
      for (const [file, hash] of Object.entries(files)) {
        const actual = createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex');
        if (actual !== hash) throw Error('Missing or changed patch ' + name + '@' + version + '/' + file);
      }
    }
  }
  for (const name of ['@pierre/diffs', '@pierre/trees']) {
    if (scope !== 'relay' && ['', 'packages/happy-app'].some(d => fs.existsSync(path.join(root, d, 'node_modules', name))))
      throw Error('Reintroduced dependency needs patch review ' + name);
  }
}
module.exports = verify;
if (require.main === module) verify(process.argv[2], process.argv[3]);
