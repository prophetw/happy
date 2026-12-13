/**
 * Git status synchronization module
 * Provides real-time git repository status tracking using remote bash commands
 */

import { InvalidateSync } from '@/utils/sync';
import { sessionBash } from './ops';
import { storage } from './storage';
import { rigCanUseShell } from './rig';
import { gitStatusCommand, parseGitStatusSummary } from './gitStatusSummary';

type ProjectPoll = {
    sync: InvalidateSync;
    sessionId: string;
    nextAttempt: number;
    timer?: ReturnType<typeof setTimeout>;
};

export class GitStatusSync {
    private projects = new Map<string, ProjectPoll>();
    private sessionToProjectKey = new Map<string, string>();

    getSync(sessionId: string): InvalidateSync {
        const projectKey = storage.getState().getSessionPathKey(sessionId);
        if (this.sessionToProjectKey.get(sessionId) !== projectKey) this.stop(sessionId);
        if (!projectKey) return new InvalidateSync(async () => {});
        this.sessionToProjectKey.set(sessionId, projectKey);

        const current = this.projects.get(projectKey);
        if (current) {
            current.sessionId = sessionId;
            return current.sync;
        }
        const poll: ProjectPoll = {
            sessionId, nextAttempt: 0,
            sync: new InvalidateSync(() => this.refresh(projectKey, poll)),
        };
        this.projects.set(projectKey, poll);
        return poll.sync;
    }

    // A background socket event must not start polling an unopened session.
    invalidate(sessionId: string): void {
        const key = this.sessionToProjectKey.get(sessionId);
        if (key) this.projects.get(key)?.sync.invalidate();
    }

    stop(sessionId: string): void {
        const key = this.sessionToProjectKey.get(sessionId);
        if (!key) return;
        this.sessionToProjectKey.delete(sessionId);
        const poll = this.projects.get(key);
        if (!poll || poll.sessionId !== sessionId) return;
        for (const [other, project] of this.sessionToProjectKey) {
            if (project === key) {
                poll.sessionId = other;
                return;
            }
        }
        clearTimeout(poll.timer);
        poll.sync.stop();
        this.projects.delete(key);
    }

    clearForSession(sessionId: string): void {
        const key = this.sessionToProjectKey.get(sessionId);
        this.stop(sessionId);
        if (key && !this.projects.has(key)) storage.getState().applyGitStatus(key, null);
    }

    private async refresh(key: string, poll: ProjectPoll): Promise<void> {
        // Single flight plus one trailing refresh per checkout. Continuous
        // updates must neither starve the refresh nor retry a broken RPC in a loop.
        const delay = poll.nextAttempt - Date.now();
        if (delay > 0) {
            poll.timer ??= setTimeout(() => {
                poll.timer = undefined;
                poll.sync.invalidate();
            }, delay);
            return;
        }
        clearTimeout(poll.timer);
        poll.timer = undefined;
        const { sessionId } = poll;
        const metadata = storage.getState().sessions[sessionId]?.metadata;
        if (!metadata?.path || !rigCanUseShell(metadata) || storage.getState().getSessionPathKey(sessionId) !== key) return;
        const isCurrent = () => this.projects.get(key) === poll && poll.sessionId === sessionId
            && storage.getState().getSessionPathKey(sessionId) === key;
        try {
            const result = await sessionBash(sessionId, { command: gitStatusCommand, cwd: metadata.path, timeout: 35000 });
            if (!isCurrent()) return;
            if (!result.success || result.exitCode !== 0) throw new Error('Git command failed');
            const status = parseGitStatusSummary(result.stdout);
            storage.getState().applyGitStatus(key, status);
            poll.nextAttempt = Date.now() + 3000;
        } catch {
            if (!isCurrent()) return;
            // Never publish partial output or leave a stale clean status visible.
            if (storage.getState().pathGitStatus[key] !== 'unavailable') {
                console.warn('Git status unavailable. Further requests will be delayed.');
            }
            storage.getState().applyGitStatus(key, 'unavailable');
            poll.nextAttempt = Date.now() + 30000;
        }
    }
}

export const gitStatusSync = new GitStatusSync();
