/**
 * Session Metadata Factory
 *
 * Creates session state and metadata objects for all backends (Claude, Codex, Gemini).
 * This follows DRY principles by providing a single implementation for all backends.
 *
 * @module createSessionMetadata
 */

import os from 'node:os';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';

import { isAbsoluteSystemPath } from 'happy-agent/automation';
import type { AgentState, Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { readAutomationCreateBinding } from '@/daemon/automationCreate';
import { projectPath } from '@/projectPath';
import type { SandboxConfig } from '@/persistence';
import packageJson from '../../package.json';

/**
 * Backend flavor identifier for session metadata.
 */
export type BackendFlavor = 'claude' | 'codex' | 'gemini' | 'opencode' | 'openclaw' | 'agy' | 'dsh' | 'codebuddy' | 'acp';

/**
 * Options for creating session metadata.
 */
export interface CreateSessionMetadataOptions {
    /** Backend flavor (claude, codex, gemini) */
    flavor: BackendFlavor;
    /** Machine ID for server identification */
    machineId: string;
    /** How the session was started */
    startedBy?: 'daemon' | 'terminal';
    /** Active sandbox config for the session, or undefined when not used */
    sandbox?: SandboxConfig;
    /** Whether the backend runs with "dangerously skip permissions" behavior */
    dangerouslySkipPermissions?: boolean;
    /** Happy session id this session was forked from. */
    parentSessionId?: string;
    /** Happy message id used as the fork rewind point. */
    forkedFromMessageId?: string;
    /** Marks this session as a hidden side chat of `parentSessionId`. */
    isSideChat?: boolean;
}

/**
 * Result containing both state and metadata for session creation.
 */
export interface SessionMetadataResult {
    /** Agent state for session */
    state: AgentState;
    /** Session metadata */
    metadata: Metadata;
}

/** Only the daemon's fixed task environment can supply this display extension. */
export function happyTaskMetadataFromEnvironment(env: NodeJS.ProcessEnv = process.env): Metadata['happyTask'] {
    const taskId = env.HAPPY_TASK_ID, originPath = env.HAPPY_TASK_ROOT, displayTitle = env.HAPPY_TASK_TITLE?.trim();
    if (!taskId || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)
        || !isAbsoluteSystemPath(originPath)
        || !displayTitle || displayTitle.length > 200) return undefined;
    return { schemaVersion: 1, taskId, origin: { path: originPath }, displayTitle };
}

export function isAutomationExecution(): boolean {
    return !!(readAutomationCreateBinding() || process.env.HAPPY_TASK_ID || process.env.HAPPY_AUTOMATION_EXECUTION === '1');
}

function getGitBranch(cwd: string): string | undefined {
    try {
        const branch = execSync('git rev-parse --abbrev-ref HEAD', {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
        }).trim();
        return branch && branch !== 'HEAD' ? branch : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Creates session state and metadata for backend agents.
 *
 * This utility consolidates the common session metadata creation logic used by
 * Codex and Gemini backends, ensuring consistency across all backend implementations.
 *
 * @param opts - Options specifying flavor, machineId, and startedBy
 * @returns Object containing state and metadata for session creation
 *
 * @example
 * ```typescript
 * const { state, metadata } = createSessionMetadata({
 *     flavor: 'gemini',
 *     machineId: settings.machineId,
 *     startedBy: opts.startedBy
 * });
 *
 * const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });
 * ```
 */
export function createSessionMetadata(opts: CreateSessionMetadataOptions): SessionMetadataResult {
    const state: AgentState = {
        controlledByUser: false,
    };
    const cwd = process.cwd();
    const gitBranch = getGitBranch(cwd);
    const happyTask = opts.startedBy === 'daemon' || process.env.HAPPY_RECONNECT_SESSION_ID ? happyTaskMetadataFromEnvironment() : undefined;

    const metadata: Metadata = {
        ...(isAutomationExecution() && { automationTask: true }),
        path: cwd,
        host: os.hostname(),
        version: packageJson.version,
        os: os.platform(),
        machineId: opts.machineId,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: projectPath(),
        happyToolsDir: resolve(projectPath(), 'tools', 'unpacked'),
        startedFromDaemon: opts.startedBy === 'daemon',
        hostPid: process.pid,
        startedBy: opts.startedBy || 'terminal',
        lifecycleState: 'running',
        lifecycleStateSince: Date.now(),
        flavor: opts.flavor,
        sandbox: opts.sandbox?.enabled ? opts.sandbox : null,
        dangerouslySkipPermissions: opts.dangerouslySkipPermissions ?? null,
        ...(happyTask ? { happyTask } : {}),
        ...(gitBranch ? { gitBranch } : {}),
        ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
        ...(opts.forkedFromMessageId ? { forkedFromMessageId: opts.forkedFromMessageId } : {}),
        ...(opts.isSideChat ? { isSideChat: true } : {}),
    };

    return { state, metadata };
}
