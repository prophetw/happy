#!/usr/bin/env node
// Runtime capability probe for a Happy worker package: verifies that its own built
// buildResumeLaunch preserves ACP identity, permission, model and effort. A retired
// record must be rejected explicitly or remain resumable by a rollback package.
// Usage: resume-compat-probe.mjs <packageRoot> <sessionsJson> <outJson> [--processes-dir <dir>] [--require-agy]
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rawArgs = process.argv.slice(2);
const positional = [];
let processesDir;
let requireAgy = false;
for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--require-agy') {
        requireAgy = true;
    } else if (arg === '--processes-dir') {
        processesDir = rawArgs[++i];
    } else {
        positional.push(arg);
    }
}

const [packageRoot, sessionsJson, outJson] = positional;
if (!packageRoot || !sessionsJson || !outJson) {
    console.error('usage: resume-compat-probe.mjs <packageRoot> <sessionsJson> <outJson> [--processes-dir <dir>] [--require-agy]');
    process.exit(64);
}

const cli = join(packageRoot, 'packages/happy-cli');
const dist = join(cli, 'dist');
if (!existsSync(dist)) {
    writeFileSync(outJson, JSON.stringify({ ok: false, reason: 'NO_DIST' }) + '\n');
    process.exit(2);
}

const tmp = mkdtempSync(join(tmpdir(), 'resume-probe-'));
const original = lstatSync(tmp);
async function probe() {
    if (!lstatSync(dist).isDirectory()) throw Error('Unsafe dist directory');
    cpSync(dist, join(tmp, 'dist'), { recursive: true });
    const repoNodeModules = resolve(dirname(fileURLToPath(import.meta.url)), '../../node_modules');
    const merge = [];
    for (const base of [join(cli, 'node_modules'), join(packageRoot, 'node_modules'), repoNodeModules]) {
        if (existsSync(base) && lstatSync(base).isDirectory()) {
            for (const entry of readdirSync(base)) {
                if (entry !== '.bin') merge.push([entry, join(base, entry)]);
            }
        }
    }
    mkdirSync(join(tmp, 'node_modules'), { recursive: true });
    for (const [name, target] of merge) {
        const dest = join(tmp, 'node_modules', name);
        if (!existsSync(dest)) {
            try { symlinkSync(target, dest); } catch { /* ignore concurrent/duplicate */ }
        }
    }

    const bundles = readdirSync(join(tmp, 'dist')).filter(f => f.endsWith('.mjs')).sort();
    let mod = null;
    for (const f of bundles) {
        const p = join(tmp, 'dist', f);
        if (!lstatSync(p).isFile()) throw Error('Unsafe probe bundle');
        const src = readFileSync(p, 'utf8');
        if (src.includes('function buildResumeLaunch')) {
            const alreadyExported = /export\s*\{[^}]*\bbuildResumeLaunch\b/.test(src)
                || /export\s+(?:async\s+)?function\s+buildResumeLaunch\b/.test(src);
            if (!alreadyExported) {
                writeFileSync(p, src + '\nexport { buildResumeLaunch };\n');
            }
            mod = pathToFileURL(p).href;
            break;
        }
    }
    if (!mod) {
        writeFileSync(outJson, JSON.stringify({ ok: false, reason: 'NO_BUILDER' }) + '\n');
        return 2;
    }

    const { buildResumeLaunch } = await import(mod);
    const sessions = { ...(JSON.parse(readFileSync(sessionsJson, 'utf8')).sessions ?? {}) };
    if (processesDir && existsSync(processesDir) && lstatSync(processesDir).isDirectory()) {
        for (const name of readdirSync(processesDir).sort()) {
            if (!name.endsWith('.json')) continue;
            try {
                const parsed = JSON.parse(readFileSync(join(processesDir, name), 'utf8'));
                if (parsed?.id && parsed?.metadata && !sessions[parsed.id]) {
                    sessions[parsed.id] = parsed;
                }
            } catch { /* ignore non-session metadata files */ }
        }
    }

    const getFlag = (args, flag) => {
        const idx = args.indexOf(flag);
        return idx >= 0 ? args[idx + 1] : undefined;
    };

    const res = {
        ok: true,
        total: 0,
        acp: 0,
        streamJson: 0,
        retiredRejected: 0,
        pass: 0,
        fail: 0,
        checks: { id: 0, engine: 0, permission: 0, model: 0, tier: 0, bypass: 0 },
        failures: [],
    };

    for (const [sid, s] of Object.entries(sessions)) {
        const md = s?.metadata || {};
        const engine = md.agyAcpSessionId ? 'acp' : (md.agyEngine ?? (md.agyConversationId ? 'stream-json' : null));
        if (!engine) continue;
        res.total += 1;
        if (engine === 'acp') res.acp += 1;
        else res.streamJson += 1;

        let args;
        try {
            args = buildResumeLaunch({ id: sid, active: true, metadata: md }).args;
        } catch (error) {
            if (engine !== 'acp' && error?.code === 'AGY_ACP_REQUIRED') {
                res.retiredRejected += 1;
                res.pass += 1;
                continue;
            }
            res.fail += 1;
            res.failures.push({ engine, why: 'throw' });
            continue;
        }

        const native = engine === 'acp' ? md.agyAcpSessionId : md.agyConversationId;
        const checks = {};
        checks.id = getFlag(args, '--resume') === native;
        checks.engine = engine === 'acp' ? getFlag(args, '--engine') === 'acp' : !args.includes('--engine');
        if (engine === 'acp') {
            checks.permission = getFlag(args, '--permission-mode') === md.agyAcpPermissionMode;
        } else {
            checks.permission = md.dangerouslySkipPermissions
                ? getFlag(args, '--permission-mode') === 'bypassPermissions'
                : true;
        }
        checks.model = (md.currentModelCode && md.currentModelCode !== 'default')
            ? getFlag(args, '--model') === md.currentModelCode
            : true;
        if (engine === 'acp') {
            checks.tier = (md.currentThoughtLevelCode && md.thoughtLevels?.length !== 0)
                ? getFlag(args, '--effort') === md.currentThoughtLevelCode
                : true;
        } else {
            const tl = md.currentThoughtLevelCode;
            checks.tier = tl
                ? ((getFlag(args, '--effort') === tl)
                    || (() => {
                        const model = getFlag(args, '--model');
                        return Boolean(model && model.toLowerCase().includes(tl.toLowerCase()));
                    })())
                : true;
        }
        if (engine === 'stream-json' && md.dangerouslySkipPermissions && checks.permission) {
            res.checks.bypass += 1;
        }
        for (const key of Object.keys(checks)) {
            if (checks[key]) res.checks[key] += 1;
        }
        if (Object.values(checks).every(Boolean)) {
            res.pass += 1;
        } else {
            res.fail += 1;
            res.failures.push({ engine, fails: Object.keys(checks).filter(k => !checks[k]) });
        }
    }

    res.ok = res.fail === 0 && (!requireAgy || res.total > 0);
    writeFileSync(outJson, JSON.stringify(res, null, 2) + '\n');
    console.log(JSON.stringify({
        ok: res.ok,
        total: res.total,
        acp: res.acp,
        streamJson: res.streamJson,
        retiredRejected: res.retiredRejected,
        pass: res.pass,
        fail: res.fail,
        checks: res.checks,
    }));
    return res.ok ? 0 : 1;
}

try {
    process.exitCode = await probe();
} catch (error) {
    writeFileSync(outJson, JSON.stringify({
        ok: false,
        reason: 'PROBE_ERROR',
        error: String(error && error.message ? error.message : error),
    }) + '\n');
    console.error(String(error && error.stack ? error.stack : error));
    process.exitCode = 2;
} finally {
    const current = lstatSync(tmp);
    if (!current.isDirectory() || original.dev !== current.dev || original.ino !== current.ino)
        throw Error('Probe directory changed');
    rmSync(tmp, { recursive: true });
}
