import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { familySync, MUSL } from 'detect-libc'
import { findWindowsExecutable } from '@/utils/detectCLI'

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk'
const require = createRequire(import.meta.url)
let cachedExecutable: string | undefined

function unwrapWindowsClaudeCmd(cmdPath: string): string | undefined {
    const dir = dirname(cmdPath)
    const directCandidates = [
        join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
        join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    ]
    for (const candidate of directCandidates) {
        if (existsSync(candidate)) return candidate
    }
    try {
        const text = readFileSync(cmdPath, 'utf8')
        const match = text.match(/%dp0%\\([^\r\n"]+\.(?:exe|js|cjs|mjs))/i)
        if (match) {
            const target = join(dir, match[1])
            if (existsSync(target)) return target
        }
    } catch { /* ignore */ }
    return undefined
}

function resolveInstalledClaudeFallback(): string | undefined {
    const explicit = process.env.CLAUDE_CODE_EXECUTABLE?.trim()
    if (explicit && existsSync(explicit)) return explicit
    if (process.platform === 'win32') {
        const hit = findWindowsExecutable('claude')
        if (!hit) return undefined
        if (/\.cmd$/i.test(hit.file) || /\.bat$/i.test(hit.file)) {
            return unwrapWindowsClaudeCmd(hit.file) ?? hit.file
        }
        return hit.file
    }
    for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
        const candidate = join(dir, 'claude')
        try {
            const st = statSync(candidate, { throwIfNoEntry: false })
            if (st?.isFile()) {
                accessSync(candidate, constants.X_OK)
                return candidate
            }
        } catch { /* continue */ }
    }
    return undefined
}

/** Resolve the SDK's bundled CLI once, falling back to an installed system Claude CLI when omitted. */
export function resolveClaudeCodeExecutable(): string {
    if (cachedExecutable) return cachedExecutable

    // Resolve from the SDK itself so pnpm/nested installs use its matching
    // optional binary dependency rather than another SDK version's binary.
    const sdkRequire = createRequire(require.resolve(SDK_PACKAGE))
    const { platform, arch } = process
    const base = `${SDK_PACKAGE}-${platform === 'android' ? 'linux' : platform}-${arch}`
    const packages = platform === 'linux'
        ? familySync() === MUSL ? [`${base}-musl`, base] : [base, `${base}-musl`]
        : [platform === 'android' ? `${base}-android` : base]
    const executable = platform === 'win32' ? 'claude.exe' : 'claude'

    // detect-libc checks the ELF interpreter/ldd first; its report fallback
    // disables network collection, avoiding synchronous socket reverse DNS.
    for (const pkg of packages) {
        try {
            const path = sdkRequire.resolve(`${pkg}/${executable}`)
            if (existsSync(path)) {
                cachedExecutable = path
                return path
            }
        } catch {
            // Match the SDK's fallback order when an optional package is absent.
        }
    }

    const fallback = resolveInstalledClaudeFallback()
    if (fallback) {
        cachedExecutable = fallback
        return fallback
    }

    throw new Error(`Native CLI binary for ${platform}-${arch} not found. Install Claude Code or reinstall ${SDK_PACKAGE} without --omit=optional.`)
}
