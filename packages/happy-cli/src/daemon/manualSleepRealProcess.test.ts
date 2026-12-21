import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { taskBackendIdle } from '@/codex/taskSleepProcesses';

const spawnedPids: number[] = [];

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

async function waitForExit(pid: number, timeoutMs = 4000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (!isAlive(pid)) return true;
        await new Promise<void>(resolve => setTimeout(resolve, 50));
    }
    return !isAlive(pid);
}

afterEach(async () => {
    while (spawnedPids.length > 0) {
        const pid = spawnedPids.pop()!;
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        try { process.kill(pid, 'SIGKILL'); } catch {}
    }
});

describe('real-process idle check & manual sleep isolation (Linux)', () => {
    it.skipIf(process.platform !== 'linux')(
        'taskBackendIdle(scope, null) confirms idle when no backend child exists, while still blocking active detached task processes',
        async () => {
            const generation = randomBytes(16).toString('hex');
            const scope = { generation };

            // 1. Spawn a real detached background process tagged with this scope -> auto-sleep probe MUST still block!
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
                detached: true,
                stdio: 'ignore',
                env: { ...process.env, HAPPY_SESSION_SLEEP_GENERATION: generation },
            });
            child.unref();
            expect(child.pid).toBeTypeOf('number');
            spawnedPids.push(child.pid!);

            // Wait briefly for child to start
            await new Promise<void>(resolve => setTimeout(resolve, 100));
            expect(isAlive(child.pid!)).toBe(true);

            const blockedProbe = await taskBackendIdle(scope, null);
            expect(blockedProbe.idle).toBe(false);
            if (!blockedProbe.idle) {
                expect(['runner-group', 'detached-task-process']).toContain(blockedProbe.reason);
            }

            // 2. Also spawn an unrelated sibling process (different generation) to verify isolation.
            const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
                detached: true,
                stdio: 'ignore',
                env: { ...process.env, HAPPY_SESSION_SLEEP_GENERATION: randomBytes(16).toString('hex') },
            });
            sibling.unref();
            spawnedPids.push(sibling.pid!);

            // 3. Stop only the target process group (simulating manual sleep release) and confirm real OS exit.
            process.kill(-child.pid!, 'SIGTERM');
            expect(await waitForExit(child.pid!)).toBe(true);
            expect(isAlive(child.pid!)).toBe(false);
            expect(await taskBackendIdle(scope, null)).toEqual({ idle: true });
            // Unrelated sibling process MUST remain alive!
            expect(isAlive(sibling.pid!)).toBe(true);

            // Clean up sibling
            process.kill(-sibling.pid!, 'SIGTERM');
            expect(await waitForExit(sibling.pid!)).toBe(true);
        },
    );
});
