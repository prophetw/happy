/**
 * Generate temporary settings file with Claude hooks for session tracking
 * 
 * Creates a settings.json file that configures Claude's SessionStart hook
 * to notify our HTTP server when sessions change (new session, resume, compact, etc.)
 */

import { join, resolve } from 'node:path';
import { writeFileSync, readFileSync, mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { projectPath } from '@/projectPath';

/**
 * Claude Code gives a settings file passed with `--settings` precedence over
 * the user's own settings for the keys it sets, including `env`. Happy already
 * passes this hook settings file on every query, so pinning the selected effort
 * here keeps the executor's personal `CLAUDE_CODE_EFFORT_LEVEL` from silently
 * replacing the level Happy asked for. Other env keys and hooks stay untouched.
 */
export function applyEffortToHookSettings<T extends Record<string, unknown>>(
    settings: T,
    effort: string | undefined,
): T {
    const currentEnv = settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
        ? settings.env as Record<string, string>
        : {};
    const env = { ...currentEnv };
    if (effort) {
        env.CLAUDE_CODE_EFFORT_LEVEL = effort;
    } else {
        delete env.CLAUDE_CODE_EFFORT_LEVEL;
    }
    const next = { ...settings } as Record<string, unknown>;
    if (Object.keys(env).length > 0) {
        next.env = env;
    } else {
        delete next.env;
    }
    return next as T;
}

/**
 * Generate a temporary settings file with SessionStart hook configuration
 *
 * @param port - The port where Happy server is listening
 * @param effort - The Claude effort selected for this session, if any
 * @returns Path to the generated settings file
 */
export function generateHookSettingsFile(port: number, effort?: string): string {
    const hooksDir = join(configuration.happyHomeDir, 'tmp', 'hooks');
    mkdirSync(hooksDir, { recursive: true });

    // Unique filename per process to avoid conflicts
    const filename = `session-hook-${process.pid}.json`;
    const filepath = join(hooksDir, filename);

    // Path to the hook forwarder script
    const forwarderScript = resolve(projectPath(), 'scripts', 'session_hook_forwarder.cjs');
    const hookCommand = `node "${forwarderScript}" ${port}`;

    const settings = applyEffortToHookSettings({
        hooks: {
            SessionStart: [
                {
                    matcher: "*",
                    hooks: [
                        {
                            type: "command",
                            command: hookCommand
                        }
                    ]
                }
            ]
        }
    }, effort);

    writeFileSync(filepath, JSON.stringify(settings, null, 2));
    logger.debug(`[generateHookSettings] Created hook settings file: ${filepath}`);

    return filepath;
}

/**
 * Update the effort pinned in an existing hook settings file. Called before a
 * new Claude query is spawned, including query rebuilds after a mode change and
 * resume, so the file always describes the turn about to run.
 */
export function updateHookSettingsEffort(filepath: string, effort: string | undefined): void {
    try {
        const settings = JSON.parse(readFileSync(filepath, 'utf8')) as Record<string, unknown>;
        writeFileSync(filepath, JSON.stringify(applyEffortToHookSettings(settings, effort), null, 2));
    } catch (error) {
        // The file is optional: failing to pin effort must not stop the turn.
        logger.debug(`[generateHookSettings] Failed to update effort on hook settings file: ${error}`);
    }
}

/**
 * Clean up the temporary hook settings file
 * 
 * @param filepath - Path to the settings file to remove
 */
export function cleanupHookSettingsFile(filepath: string): void {
    try {
        if (existsSync(filepath)) {
            unlinkSync(filepath);
            logger.debug(`[generateHookSettings] Cleaned up hook settings file: ${filepath}`);
        }
    } catch (error) {
        logger.debug(`[generateHookSettings] Failed to cleanup hook settings file: ${error}`);
    }
}

