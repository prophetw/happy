import { cpSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

// Preserve pnpm's installed, locked links. A filtered workspace install can
// materialize unrelated importer snapshots in .pnpm, so copy only reachable entries.
const [source, destination, ...packages] = process.argv.slice(2);
const virtualStore = join(source, 'node_modules', '.pnpm');
const seen = new Set();

function copy(path) {
    const target = join(destination, relative(source, path));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(path, target, { recursive: true, verbatimSymlinks: true });
}

function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('@')) visit(path);
        if (!entry.isSymbolicLink()) continue;
        const real = realpathSync(path);
        if (!real.startsWith(`${virtualStore}/`)) continue;
        const name = relative(virtualStore, real).split('/')[0];
        if (seen.has(name)) continue;
        seen.add(name);
        const storeEntry = join(virtualStore, name);
        copy(storeEntry);
        visit(join(storeEntry, 'node_modules'));
    }
}

for (const pkg of packages) {
    const directory = join(source, 'packages', pkg);
    copy(join(directory, 'package.json'));
    copy(join(directory, 'node_modules'));
    visit(join(directory, 'node_modules'));
}
