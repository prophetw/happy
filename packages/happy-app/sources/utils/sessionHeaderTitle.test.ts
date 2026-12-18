import { describe, expect, it } from 'vitest';
import type { Metadata } from '@/sync/storageTypes';
import {
    resolveSessionHeaderSegmentLayout,
    resolveSessionHeaderTitle,
} from './sessionHeaderTitle';

function makeMetadata(overrides: Partial<Metadata> = {}): Metadata {
    return {
        path: '/home/dev/code/testLoop',
        host: 'DESKTOP-8UT4P0P',
        machineId: 'machine-uuid-4090',
        ...overrides,
    } as Metadata;
}

describe('resolveSessionHeaderTitle', () => {
    it('formats machine displayName, project directory last segment, and live git branch in order', () => {
        const result = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/testLoop', gitBranch: 'old-branch' }),
            machine: { id: 'machine-uuid-4090', metadata: { displayName: '4090Wsl2', host: 'DESKTOP-8UT4P0P' } },
            gitStatus: { branch: 'main' },
        });

        expect(result).toEqual({
            machineName: '4090Wsl2',
            projectName: 'testLoop',
            branchName: 'main',
            parts: [
                { kind: 'machine', value: '4090Wsl2' },
                { kind: 'project', value: 'testLoop' },
                { kind: 'branch', value: 'main' },
            ],
            text: '4090Wsl2 · testLoop · main',
        });
    });

    it('distinguishes same main branch across different projects and different machines', () => {
        const testLoopOn4090 = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/testLoop', machineId: 'm-4090' }),
            machine: { id: 'm-4090', metadata: { displayName: '4090Wsl2', host: 'win-4090' } },
            gitStatus: { branch: 'main' },
        });
        const happyOn4090 = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/happy', machineId: 'm-4090' }),
            machine: { id: 'm-4090', metadata: { displayName: '4090Wsl2', host: 'win-4090' } },
            gitStatus: { branch: 'main' },
        });
        const testLoopOnMini = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/Users/dev/code/testLoop', machineId: 'm-mini' }),
            machine: { id: 'm-mini', metadata: { displayName: 'MiniNeo', host: 'mini-neo.local' } },
            gitStatus: { branch: 'main' },
        });

        expect(testLoopOn4090.text).toBe('4090Wsl2 · testLoop · main');
        expect(happyOn4090.text).toBe('4090Wsl2 · happy · main');
        expect(testLoopOnMini.text).toBe('MiniNeo · testLoop · main');
    });

    it('uses happyTask origin path instead of Happy Control temporary or worktree hash paths', () => {
        const hashA = 'a'.repeat(64);
        const hashB = 'b'.repeat(64);
        const worktreeTask = resolveSessionHeaderTitle({
            metadata: makeMetadata({
                path: `/home/dev/.local/state/happy-control/machines/${hashA}/worktrees/${hashB}`,
                happyTask: {
                    schemaVersion: 1,
                    taskId: 'task-1',
                    origin: { path: '/home/dev/code/testLoop' },
                    displayTitle: 'Dot 任务标题',
                },
            }),
            machine: { id: 'machine-uuid-4090', metadata: { displayName: '4090Wsl2' } },
            gitStatus: { branch: 'feat/header-title' },
        });

        expect(worktreeTask.text).toBe('4090Wsl2 · testLoop · feat/header-title');

        const orphanTempWorktree = resolveSessionHeaderTitle({
            metadata: makeMetadata({
                path: `/home/dev/.local/state/happy-control/machines/${hashA}/temporary/${hashB}`,
                happyTask: undefined,
            }),
            machine: { id: 'machine-uuid-4090', metadata: { displayName: '4090Wsl2' } },
            gitStatus: { branch: 'main' },
        });

        expect(orphanTempWorktree.projectName).toBeNull();
        expect(orphanTempWorktree.text).toBe('4090Wsl2 · main');
    });

    it('extracts repo directory name from CLI worktree and Windows paths instead of worktree random name', () => {
        const cliWorktree = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/happy/.dev/worktree/sleepy-fox' }),
            machine: { id: 'm1', metadata: { displayName: '4090Wsl2' } },
            gitStatus: { branch: 'fix/session-header' },
        });
        expect(cliWorktree.text).toBe('4090Wsl2 · happy · fix/session-header');

        const winPath = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: 'D:\\workspace\\bim-engine\\', host: 'WIN-4090' }),
            machine: null,
            gitStatus: { branch: 'main' },
        });
        expect(winPath.text).toBe('WIN-4090 · bim-engine · main');

        const rigWorkspace = resolveSessionHeaderTitle({
            metadata: makeMetadata({
                path: '/Users/dev/worktrees/random-otter',
                project: { id: 'proj-1', kind: 'git', name: 'happy' },
                workspace: { id: 'ws-1', kind: 'git', name: 'random-otter' },
            }),
            machine: { id: 'm2', metadata: { displayName: 'MacStudio' } },
            gitStatus: { branch: 'feat/rig-header' },
        });
        expect(rigWorkspace.text).toBe('MacStudio · happy · feat/rig-header');
    });

    it('falls back cleanly on late metadata, non-Git repos, detached HEAD, and missing or opaque machine IDs', () => {
        const lateInitial = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/testLoop', host: 'DESKTOP-8UT4P0P', gitBranch: undefined }),
            machine: null,
            gitStatus: null,
        });
        expect(lateInitial.text).toBe('DESKTOP-8UT4P0P · testLoop');

        const lateHydrated = resolveSessionHeaderTitle({
            metadata: makeMetadata({ path: '/home/dev/code/testLoop', host: 'DESKTOP-8UT4P0P', gitBranch: 'dev' }),
            machine: { id: 'machine-uuid-4090', metadata: { displayName: '4090Wsl2', host: 'DESKTOP-8UT4P0P' } },
            gitStatus: { branch: 'main' },
        });
        expect(lateHydrated.text).toBe('4090Wsl2 · testLoop · main');

        const opaqueMachine = resolveSessionHeaderTitle({
            metadata: makeMetadata({
                path: '/home/dev/notes',
                host: '550e8400-e29b-41d4-a716-446655440000',
                machineId: '550e8400-e29b-41d4-a716-446655440000',
                gitBranch: '(detached)',
            }),
            machine: { id: '550e8400-e29b-41d4-a716-446655440000', metadata: null },
            gitStatus: { branch: null },
        });
        expect(opaqueMachine.machineName).toBeNull();
        expect(opaqueMachine.branchName).toBeNull();
        expect(opaqueMachine.text).toBe('notes');

        const completelyMissing = resolveSessionHeaderTitle({
            metadata: null,
            machine: null,
            gitStatus: null,
        });
        expect(completelyMissing.parts).toEqual([]);
        expect(completelyMissing.text).toBe('');
    });
});

describe('resolveSessionHeaderSegmentLayout', () => {
    it('prioritizes project visibility with flexShrink 0 and larger maxWidth on narrow widths', () => {
        const parts = [
            { kind: 'machine' as const, value: 'very-long-workstation-machine-hostname' },
            { kind: 'project' as const, value: 'testLoop' },
            { kind: 'branch' as const, value: 'feat/extremely-long-branch-name' },
        ];
        const layout = resolveSessionHeaderSegmentLayout(parts, 220);

        expect(layout.project.flexShrink).toBe(0);
        expect(layout.machine.flexShrink).toBe(1);
        expect(layout.branch.flexShrink).toBe(1);
        expect(layout.project.maxWidth!).toBeGreaterThan(layout.machine.maxWidth!);
        expect(layout.project.maxWidth!).toBeGreaterThan(layout.branch.maxWidth!);
    });

    it('keeps project protected when only two segments are present', () => {
        const parts = [
            { kind: 'machine' as const, value: 'very-long-machine-name' },
            { kind: 'project' as const, value: 'testLoop' },
        ];
        const layout = resolveSessionHeaderSegmentLayout(parts, 220);

        expect(layout.project.flexShrink).toBe(0);
        expect(layout.machine.flexShrink).toBe(1);
        expect(layout.project.maxWidth!).toBeGreaterThan(layout.machine.maxWidth!);
    });
});
