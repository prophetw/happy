import { cpSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/**
 * Slimmed pnpm dependency stager for Happy Windows WSL2 Worker runtime.
 * Excludes:
 *  - @slopus/happy-terminal (opt-in HAPPY_BOOT_AGENT only; otherwise pulls prisma/pglite/typescript + duplicate claude-agent-sdk@0.3.260/0.3.246)
 *  - linux-x64-musl / darwin / win32 optional SDK binaries (WSL2 Ubuntu/Debian is linux-x64 glibc)
 */
const [source, destination, ...packages] = process.argv.slice(2);
const virtualStore = join(source, 'node_modules', '.pnpm');
const seen = new Set();

function isExcludedStoreEntry(name) {
    if (name.startsWith('@slopus+happy-terminal@')) return true;
    if (name.startsWith('@slopus+happy-providers@')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-linux-x64-musl@')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-linux-arm64')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-darwin-')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-win32-')) return true;
    if (name.startsWith('@prisma+client@') || name.startsWith('prisma@') || name.startsWith('@electric-sql+pglite@') || name.startsWith('typescript@')) return true;
    return false;
}

function isExcludedLinkName(entryName) {
    return entryName === 'happy-terminal' || entryName === 'happy-providers'
        || entryName.startsWith('claude-agent-sdk-linux-x64-musl')
        || entryName.startsWith('claude-agent-sdk-linux-arm64')
        || entryName.startsWith('claude-agent-sdk-darwin-')
        || entryName.startsWith('claude-agent-sdk-win32-');
}

function copy(path) {
    const target = join(destination, relative(source, path));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(path, target, { recursive: true, verbatimSymlinks: true });
}

function pruneExcludedSymlinks(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('@')) {
            pruneExcludedSymlinks(full);
            continue;
        }
        if (entry.isSymbolicLink() && isExcludedLinkName(entry.name)) {
            rmSync(full, { force: true });
        }
    }
}

function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = join(directory, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('@')) {
            visit(full);
            continue;
        }
        if (!entry.isSymbolicLink()) continue;
        if (isExcludedLinkName(entry.name)) continue;
        const real = realpathSync(full);
        if (!real.startsWith(`${virtualStore}/`)) continue;
        const name = relative(virtualStore, real).split('/')[0];
        if (isExcludedStoreEntry(name)) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        const storeEntry = join(virtualStore, name);
        copy(storeEntry);
        const nested = join(storeEntry, 'node_modules');
        try {
            pruneExcludedSymlinks(join(destination, relative(source, nested)));
            visit(nested);
        } catch {}
    }
}

for (const pkg of packages) {
    const directory = join(source, 'packages', pkg);
    copy(join(directory, 'package.json'));
    copy(join(directory, 'node_modules'));
    pruneExcludedSymlinks(join(destination, 'packages', pkg, 'node_modules'));
    visit(join(directory, 'node_modules'));
}
