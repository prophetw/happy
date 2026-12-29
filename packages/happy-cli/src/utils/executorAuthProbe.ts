import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readProviderRuntimeEnvFile } from '@/daemon/providerRuntimeEnv';

export interface OfficialCliAuthProbeResult {
    verified: boolean;
    loggedIn: boolean;
    authMode: 'api_key' | 'official_login' | 'none';
    authSource: string;
}

export interface CliReadOnlyResult {
    ok: boolean;
    exitCode: number;
    stdout: string;
    stderr: string;
}

export type CliReadOnlyRunner = (
    binPath: string,
    args: string[],
    opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => CliReadOnlyResult;

const CLI_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

function resolveCliInvocation(binPath: string, args: string[]): { cmd: string; finalArgs: string[] } {
    if (/\.(cjs|mjs|js)$/i.test(binPath)) {
        return { cmd: process.execPath, finalArgs: [binPath, ...args] };
    }
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
        return { cmd: process.env.ComSpec || 'cmd.exe', finalArgs: ['/d', '/s', '/c', binPath, ...args] };
    }
    return { cmd: binPath, finalArgs: args };
}

export function runCliReadOnly(
    binPath: string,
    args: string[] = [],
    opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): CliReadOnlyResult {
    const timeoutMs = opts.timeoutMs ?? 5000;
    const env = opts.env ?? process.env;
    try {
        const { cmd, finalArgs } = resolveCliInvocation(binPath, args);
        const res = spawnSync(cmd, finalArgs, {
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: CLI_PROBE_MAX_BUFFER_BYTES,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env,
        });
        const stdout = typeof res.stdout === 'string' ? res.stdout : '';
        const stderr = typeof res.stderr === 'string' ? res.stderr : '';
        if (!res.error && res.signal === null && res.status === 0) {
            return { ok: true, exitCode: 0, stdout, stderr };
        }
        return {
            ok: false,
            exitCode: typeof res.status === 'number' && res.status !== 0 ? res.status : 1,
            stdout,
            stderr,
        };
    } catch (err: any) {
        return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: err?.message || String(err),
        };
    }
}

export type CliReadOnlyAsyncRunner = (
    binPath: string,
    args: string[],
    opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<CliReadOnlyResult>;

export function runCliReadOnlyAsync(
    binPath: string,
    args: string[] = [],
    opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<CliReadOnlyResult> {
    const timeoutMs = opts.timeoutMs ?? 4000;
    const env = opts.env ?? process.env;
    const { cmd, finalArgs } = resolveCliInvocation(binPath, args);
    return new Promise((resolve) => {
        try {
            execFile(cmd, finalArgs, {
                encoding: 'utf8',
                timeout: timeoutMs,
                maxBuffer: CLI_PROBE_MAX_BUFFER_BYTES,
                windowsHide: true,
                env,
            }, (err, stdout, stderr) => {
                if (!err) {
                    resolve({ ok: true, exitCode: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
                    return;
                }
                const anyErr = err as any;
                resolve({
                    ok: false,
                    exitCode: typeof anyErr?.code === 'number' && anyErr.code !== 0 ? anyErr.code : 1,
                    stdout: String(stdout ?? ''),
                    stderr: String(stderr ?? ''),
                });
            });
        } catch (err: any) {
            resolve({ ok: false, exitCode: 1, stdout: '', stderr: err?.message || String(err) });
        }
    });
}

function parseClaudeOfficialAuthResult(res: CliReadOnlyResult): OfficialCliAuthProbeResult {
    const raw = (res.stdout || res.stderr || '').trim();
    const jsonStart = raw.indexOf('{');
    const jsonEnd = raw.lastIndexOf('}');
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
        try {
            const parsed = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as {
                loggedIn?: unknown;
                authMethod?: unknown;
            };
            if (typeof parsed.loggedIn === 'boolean') {
                const method = typeof parsed.authMethod === 'string' && parsed.authMethod ? parsed.authMethod : 'unknown';
                return {
                    verified: true,
                    loggedIn: parsed.loggedIn,
                    authMode: parsed.loggedIn ? (/api.?key/i.test(method) ? 'api_key' : 'official_login') : 'none',
                    authSource: parsed.loggedIn ? `official-cli-status:${method}` : 'official-cli-status:logged_out',
                };
            }
        } catch { /* fall through to unverified */ }
    }
    return {
        verified: false,
        loggedIn: false,
        authMode: 'none',
        authSource: 'official-cli-status:unverified',
    };
}

function parseCodexOfficialAuthResult(res: CliReadOnlyResult): OfficialCliAuthProbeResult {
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (res.ok && /logged in/i.test(combined) && !/not logged in/i.test(combined)) {
        const isApiKey = /api.?key/i.test(combined);
        return {
            verified: true,
            loggedIn: true,
            authMode: isApiKey ? 'api_key' : 'official_login',
            authSource: isApiKey ? 'official-cli-status:api_key' : 'official-cli-status:subscription',
        };
    }
    if (/not logged in/i.test(combined)) {
        return {
            verified: true,
            loggedIn: false,
            authMode: 'none',
            authSource: 'official-cli-status:logged_out',
        };
    }
    return {
        verified: false,
        loggedIn: false,
        authMode: 'none',
        authSource: 'official-cli-status:unverified',
    };
}

export async function probeClaudeOfficialAuthAsync(
    claudeBin: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner; asyncRunner?: CliReadOnlyAsyncRunner },
): Promise<OfficialCliAuthProbeResult> {
    const env = cleanUserCliEnv(opts?.env ?? process.env, [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'ANTHROPIC_BASE_URL',
    ]);
    const res = opts?.runner
        ? opts.runner(claudeBin, ['auth', 'status'], { timeoutMs: 3500, env })
        : await (opts?.asyncRunner ?? runCliReadOnlyAsync)(claudeBin, ['auth', 'status'], { timeoutMs: 3500, env });
    return parseClaudeOfficialAuthResult(res);
}

export async function probeCodexOfficialAuthAsync(
    codexBin: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner; asyncRunner?: CliReadOnlyAsyncRunner },
): Promise<OfficialCliAuthProbeResult> {
    const env = cleanUserCliEnv(opts?.env ?? process.env, ['CODEX_HOME', 'OPENAI_API_KEY']);
    const res = opts?.runner
        ? opts.runner(codexBin, ['login', 'status'], { timeoutMs: 3500, env })
        : await (opts?.asyncRunner ?? runCliReadOnlyAsync)(codexBin, ['login', 'status'], { timeoutMs: 3500, env });
    return parseCodexOfficialAuthResult(res);
}

function cleanUserCliEnv(baseEnv: NodeJS.ProcessEnv, unsetKeys: readonly string[]): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...baseEnv };
    for (const key of unsetKeys) delete next[key];
    return next;
}

/**
 * Check Claude Code authentication via the official read-only `claude auth status` command.
 * Never reads, copies, prints, or uploads credential files or tokens.
 */
export function probeClaudeOfficialAuth(
    claudeBin: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner },
): OfficialCliAuthProbeResult {
    const runner = opts?.runner ?? runCliReadOnly;
    const env = cleanUserCliEnv(opts?.env ?? process.env, [
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_AUTH_TOKEN',
        'CLAUDE_CONFIG_DIR',
        'ANTHROPIC_BASE_URL',
    ]);
    const res = runner(claudeBin, ['auth', 'status'], { timeoutMs: 6000, env });
    return parseClaudeOfficialAuthResult(res);
}

/**
 * Check Codex authentication via the official read-only `codex login status` command.
 * Never reads, copies, prints, or uploads auth.json or tokens.
 */
export function probeCodexOfficialAuth(
    codexBin: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner },
): OfficialCliAuthProbeResult {
    const runner = opts?.runner ?? runCliReadOnly;
    const env = cleanUserCliEnv(opts?.env ?? process.env, ['CODEX_HOME', 'OPENAI_API_KEY']);
    const res = runner(codexBin, ['login', 'status'], { timeoutMs: 6000, env });
    return parseCodexOfficialAuthResult(res);
}

const authCache = new Map<string, { authenticated: Promise<boolean>; expiresAt: number }>();
const AUTH_CACHE_TTL_MS = 120_000;

export function clearExecutorAuthCache() {
    authCache.clear();
}

export function extractBinaryPathFromStatKey(encoded: string | undefined): string | null {
    if (!encoded) return null;
    try {
        const parsed = JSON.parse(encoded);
        if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0 && existsSync(parsed[0])) {
            return parsed[0];
        }
    } catch { /* ignore */ }
    return null;
}

/**
 * Determine whether an installed Codex or Claude binary has verified authentication
 * via Happy's bound BYOK provider runtime, ambient env key presence, or official CLI status.
 */
export async function isExecutorOfficiallyAuthenticated(
    agent: 'claude' | 'codex',
    binPath: string,
    runtimeEnvPath?: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner; asyncRunner?: CliReadOnlyAsyncRunner; bypassCache?: boolean },
): Promise<boolean> {
    const env = opts?.env ?? process.env;
    if (runtimeEnvPath) {
        const runtime = readProviderRuntimeEnvFile(runtimeEnvPath);
        const entry = runtime?.byAgent?.[agent];
        if (entry?.authMode === 'api_key' && entry.profileId) {
            return true;
        }
    }
    if (agent === 'claude') {
        if ((env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY.trim())
            || (env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_AUTH_TOKEN.trim())) {
            return true;
        }
    } else if (agent === 'codex') {
        if (env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim()) {
            return true;
        }
    }
    const cacheKey = `${agent}:${binPath}`;
    if (!opts?.bypassCache) {
        const hit = authCache.get(cacheKey);
        if (hit && Date.now() < hit.expiresAt) return hit.authenticated;
    }
    // Keep the daemon's six-second deadline and share only this in-flight
    // status check. Clearing the cache also fences late subprocess results.
    const start = performance.now();
    const asyncRunner: CliReadOnlyAsyncRunner = (cmd, args, options) =>
        (opts?.asyncRunner ?? runCliReadOnlyAsync)(cmd, args, { ...options, timeoutMs: 6000 });
    const probe = agent === 'claude' ? probeClaudeOfficialAuthAsync : probeCodexOfficialAuthAsync;
    const authenticated = probe(binPath, { ...opts, asyncRunner }).then(result => {
        const entry = authCache.get(cacheKey);
        if (entry?.authenticated !== authenticated) return false;
        entry.expiresAt = Date.now() + AUTH_CACHE_TTL_MS;
        return result.loggedIn;
    }, () => {
        if (authCache.get(cacheKey)?.authenticated === authenticated) authCache.delete(cacheKey);
        return false;
    });
    authCache.set(cacheKey, { authenticated, expiresAt: Infinity });
    return authenticated.finally(() => {
        const durationMs = Math.round(performance.now() - start);
        if (durationMs >= 500) {
            try { console.info(JSON.stringify({ event: 'automation-auth-timing', agent, durationMs })); } catch { /* diagnostic only */ }
        }
    });
}
