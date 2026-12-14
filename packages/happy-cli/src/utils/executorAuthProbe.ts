import { execFile, execFileSync } from 'node:child_process';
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

export function runCliReadOnly(
    binPath: string,
    args: string[] = [],
    opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): CliReadOnlyResult {
    const timeoutMs = opts.timeoutMs ?? 5000;
    const env = opts.env ?? process.env;
    try {
        let cmd = binPath;
        let finalArgs = args;
        if (/\.(cjs|mjs|js)$/i.test(binPath)) {
            cmd = process.execPath;
            finalArgs = [binPath, ...args];
        } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
            cmd = process.env.ComSpec || 'cmd.exe';
            finalArgs = ['/d', '/s', '/c', binPath, ...args];
        }
        const stdout = execFileSync(cmd, finalArgs, {
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            env,
        });
        return { ok: true, exitCode: 0, stdout: String(stdout ?? ''), stderr: '' };
    } catch (err: any) {
        return {
            ok: false,
            exitCode: typeof err?.status === 'number' ? err.status : 1,
            stdout: typeof err?.stdout === 'string'
                ? err.stdout
                : (Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8') : ''),
            stderr: typeof err?.stderr === 'string'
                ? err.stderr
                : (Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : ''),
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
    let cmd = binPath;
    let finalArgs = args;
    if (/\.(cjs|mjs|js)$/i.test(binPath)) {
        cmd = process.execPath;
        finalArgs = [binPath, ...args];
    } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
        cmd = process.env.ComSpec || 'cmd.exe';
        finalArgs = ['/d', '/s', '/c', binPath, ...args];
    }
    return new Promise((resolve) => {
        try {
            execFile(cmd, finalArgs, {
                encoding: 'utf8',
                timeout: timeoutMs,
                maxBuffer: 1024 * 1024,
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
                    exitCode: typeof anyErr?.code === 'number' ? anyErr.code : 1,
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

const authCache = new Map<string, { authenticated: boolean; expiresAt: number }>();
const AUTH_CACHE_TTL_MS = 20_000;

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
export function isExecutorOfficiallyAuthenticated(
    agent: 'claude' | 'codex',
    binPath: string,
    runtimeEnvPath?: string,
    opts?: { env?: NodeJS.ProcessEnv; runner?: CliReadOnlyRunner; bypassCache?: boolean },
): boolean {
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
    const result = agent === 'claude'
        ? probeClaudeOfficialAuth(binPath, opts)
        : probeCodexOfficialAuth(binPath, opts);
    authCache.set(cacheKey, { authenticated: result.loggedIn, expiresAt: Date.now() + AUTH_CACHE_TTL_MS });
    return result.loggedIn;
}
