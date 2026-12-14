import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

/**
 * Slimmed pnpm dependency stager for Happy Windows Client + Worker packages.
 *
 * Modes:
 *   default (linux-pnpm): Preserves pnpm virtual store symlinks for worker-runtime-linux-x64.tar.gz (WSL2 ext4).
 *   --mode=win-flat     : Materializes a zero-symlink hoisted node_modules tree for worker-win/ (native Windows ZIP).
 *
 * Excludes in both modes:
 *  - @slopus/happy-terminal & @slopus/happy-providers (pulls prisma/pglite/typescript + duplicate SDKs)
 *  - Platform-mismatched / huge optional claude-agent-sdk native binaries (for win-flat, claudeExecutable.ts
 *    falls back cleanly to user's installed claude CLI without bundling 300+ MB duplicate binary).
 */
const rawArgs = process.argv.slice(2);
let mode = 'linux-pnpm';
const positional = [];
for (const a of rawArgs) {
    if (a.startsWith('--mode=')) mode = a.slice('--mode='.length);
    else positional.push(a);
}
const [source, destination, ...packages] = positional;
if (!source || !destination || packages.length === 0) {
    throw new Error('Usage: stage-worker-deps.mjs [--mode=linux-pnpm|win-flat] <source> <destination> <pkg...>');
}

const virtualStore = join(source, 'node_modules', '.pnpm');
const seen = new Set();

function isExcludedStoreEntry(name) {
    if (name.startsWith('@slopus+happy-terminal@')) return true;
    if (name.startsWith('@slopus+happy-providers@')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-linux-x64-musl@')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-linux-arm64')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-darwin-')) return true;
    if (name.startsWith('@anthropic-ai+claude-agent-sdk-win32-')) return true;
    if (mode === 'win-flat' && name.startsWith('@anthropic-ai+claude-agent-sdk-linux-')) return true;
    if (name.startsWith('@prisma+client@') || name.startsWith('prisma@') || name.startsWith('@electric-sql+pglite@') || name.startsWith('typescript@')) return true;
    return false;
}

function isExcludedLinkName(entryName) {
    if (entryName === 'happy-terminal' || entryName === 'happy-providers') return true;
    if (entryName.startsWith('claude-agent-sdk-linux-x64-musl')) return true;
    if (entryName.startsWith('claude-agent-sdk-linux-arm64')) return true;
    if (entryName.startsWith('claude-agent-sdk-darwin-')) return true;
    if (entryName.startsWith('claude-agent-sdk-win32-')) return true;
    if (mode === 'win-flat' && entryName.startsWith('claude-agent-sdk-linux-')) return true;
    return false;
}

function copyVerbatim(srcPath) {
    const target = join(destination, relative(source, srcPath));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(srcPath, target, { recursive: true, verbatimSymlinks: true });
}

function pruneExcludedSymlinks(dir) {
    if (!existsSync(dir)) return;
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

function runLinuxPnpmMode() {
    function visit(directory) {
        if (!existsSync(directory)) return;
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const full = join(directory, entry.name);
            if (entry.isDirectory() && entry.name.startsWith('@')) {
                visit(full);
                continue;
            }
            if (!entry.isSymbolicLink()) continue;
            if (isExcludedLinkName(entry.name)) continue;
            const real = realpathSync(full);
            if (!real.startsWith(`${virtualStore}${sep}`)) continue;
            const name = relative(virtualStore, real).split(sep)[0];
            if (isExcludedStoreEntry(name)) continue;
            if (seen.has(name)) continue;
            seen.add(name);
            const storeEntry = join(virtualStore, name);
            copyVerbatim(storeEntry);
            const nested = join(storeEntry, 'node_modules');
            try {
                pruneExcludedSymlinks(join(destination, relative(source, nested)));
                visit(nested);
            } catch {}
        }
    }

    for (const pkg of packages) {
        const directory = join(source, 'packages', pkg);
        copyVerbatim(join(directory, 'package.json'));
        copyVerbatim(join(directory, 'node_modules'));
        pruneExcludedSymlinks(join(destination, 'packages', pkg, 'node_modules'));
        visit(join(directory, 'node_modules'));
    }
}

function collectNodeModulesLinks(nmDir) {
    const links = new Map(); // pkgName -> realPath
    if (!existsSync(nmDir)) return links;
    const walk = (dir, scopePrefix = '') => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === '.bin' || entry.name === '.pnpm') continue;
            const full = join(dir, entry.name);
            if (!scopePrefix && entry.isDirectory() && entry.name.startsWith('@')) {
                walk(full, entry.name);
                continue;
            }
            if (isExcludedLinkName(entry.name)) continue;
            const pkgName = scopePrefix ? `${scopePrefix}/${entry.name}` : entry.name;
            try {
                const st = lstatSync(full);
                if (!st.isSymbolicLink() && !st.isDirectory()) continue;
                const real = realpathSync(full);
                links.set(pkgName, real);
            } catch {}
        }
    };
    walk(nmDir);
    return links;
}

function copyDirNoSymlinks(srcDir, dstDir) {
    mkdirSync(dirname(dstDir), { recursive: true });
    cpSync(srcDir, dstDir, {
        recursive: true,
        dereference: true,
        filter: (p) => {
            const rel = relative(srcDir, p);
            if (!rel) return true;
            const parts = rel.split(sep);
            if (parts.includes('.bin') || parts.includes('.pnpm')) return false;
            // Skip nested node_modules inside pnpm store packages; handled explicitly by dependency graph
            if (parts[0] === 'node_modules') return false;
            const base = parts[parts.length - 1];
            // Strip sourcemaps, TypeScript declaration files, and package tests/examples to shrink ZIP & avoid Windows MAX_PATH
            if (base.endsWith('.map') || base.endsWith('.d.ts') || base.endsWith('.d.mts') || base.endsWith('.d.cts')) return false;
            if (parts.includes('__tests__') || parts.includes('examples') || parts.includes('test') || parts.includes('tests')) return false;
            return true;
        },
    });
}

function runWinFlatMode() {
    // Map storeKey ("<entryId>::<pkgName>") -> { entryId, pkgName, realDir, deps: Map<depPkgName, depStoreKey> }
    const nodes = new Map();
    const workspaceDeps = new Map(); // pkg -> Map<depPkgName, depStoreKey>
    const refCounts = new Map(); // pkgName -> Map<storeKey, count>

    function recordRef(pkgName, storeKey) {
        let m = refCounts.get(pkgName);
        if (!m) { m = new Map(); refCounts.set(pkgName, m); }
        m.set(storeKey, (m.get(storeKey) || 0) + 1);
    }

    function resolveStoreNode(pkgName, realDir) {
        if (!realDir.startsWith(`${virtualStore}${sep}`)) {
            // Workspace package link (e.g. packages/happy-wire or packages/happy-agent) — materialized separately
            return null;
        }
        const entryId = relative(virtualStore, realDir).split(sep)[0];
        if (isExcludedStoreEntry(entryId)) return null;
        const storeKey = `${entryId}::${pkgName}`;
        recordRef(pkgName, storeKey);
        if (nodes.has(storeKey)) return storeKey;

        const node = { entryId, pkgName, realDir, deps: new Map() };
        nodes.set(storeKey, node);

        const storeNodeModules = join(virtualStore, entryId, 'node_modules');
        const siblingLinks = collectNodeModulesLinks(storeNodeModules);
        for (const [depPkgName, depRealDir] of siblingLinks.entries()) {
            if (depPkgName === pkgName && depRealDir === realDir) continue;
            const depKey = resolveStoreNode(depPkgName, depRealDir);
            if (depKey) node.deps.set(depPkgName, depKey);
        }
        return storeKey;
    }

    for (const pkg of packages) {
        const srcPkgDir = join(source, 'packages', pkg);
        const dstPkgDir = join(destination, 'packages', pkg);
        mkdirSync(dstPkgDir, { recursive: true });
        cpSync(join(srcPkgDir, 'package.json'), join(dstPkgDir, 'package.json'));

        const depsMap = new Map();
        const links = collectNodeModulesLinks(join(srcPkgDir, 'node_modules'));
        for (const [depPkgName, depRealDir] of links.entries()) {
            const depKey = resolveStoreNode(depPkgName, depRealDir);
            if (depKey) depsMap.set(depPkgName, depKey);
        }
        workspaceDeps.set(pkg, depsMap);
    }

    // Choose hoisted version per package name (highest ref count wins)
    const hoisted = new Map(); // pkgName -> storeKey
    for (const [pkgName, counts] of refCounts.entries()) {
        let bestKey = null;
        let bestCount = -1;
        for (const [key, count] of counts.entries()) {
            if (count > bestCount) { bestCount = count; bestKey = key; }
        }
        if (bestKey) hoisted.set(pkgName, bestKey);
    }

    const rootNodeModules = join(destination, 'node_modules');
    mkdirSync(rootNodeModules, { recursive: true });

    // Materialize every hoisted package once into destination/node_modules/<pkgName>
    for (const [pkgName, storeKey] of hoisted.entries()) {
        const node = nodes.get(storeKey);
        const dst = join(rootNodeModules, pkgName);
        copyDirNoSymlinks(node.realDir, dst);
    }

    // Materialize non-hoisted version conflicts recursively under the requiring package's node_modules
    function materializeConflicts(parentDir, depsMap, ancestorKeys) {
        for (const [depPkgName, depKey] of depsMap.entries()) {
            if (hoisted.get(depPkgName) === depKey) continue;
            if (ancestorKeys.has(depKey)) continue;
            const depNode = nodes.get(depKey);
            const nestedDst = join(parentDir, 'node_modules', depPkgName);
            if (!existsSync(nestedDst)) {
                copyDirNoSymlinks(depNode.realDir, nestedDst);
                const nextAncestors = new Set(ancestorKeys);
                nextAncestors.add(depKey);
                materializeConflicts(nestedDst, depNode.deps, nextAncestors);
            }
        }
    }

    for (const [pkgName, storeKey] of hoisted.entries()) {
        const node = nodes.get(storeKey);
        materializeConflicts(join(rootNodeModules, pkgName), node.deps, new Set([storeKey]));
    }
    for (const [pkg, depsMap] of workspaceDeps.entries()) {
        materializeConflicts(join(destination, 'packages', pkg), depsMap, new Set());
    }

    console.log(`[stage-worker-deps] win-flat staged ${hoisted.size} hoisted packages (${nodes.size} total graph nodes), zero symlinks.`);
}

if (mode === 'win-flat') {
    runWinFlatMode();
} else if (mode === 'linux-pnpm') {
    runLinuxPnpmMode();
} else {
    throw new Error(`Unknown mode: ${mode}`);
}
