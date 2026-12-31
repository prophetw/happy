import { describe, expect, it } from 'vitest';
import type { Session } from '@/sync/storageTypes';
import type { SessionRowData } from '@/sync/storage';
import { buildPathProjectGroups } from '@/sync/projectGroups';
import { buildProjectHomeRows } from './projectHomeList';
import { buildTestloopDotsListItem, testloopDotsKind } from '@/sync/testloopDotsList';
import { buildFlatSessionRows, toFlatSessionRow } from './flatSessionList';
import { getSessionShortcutIdsInDisplayOrder } from './sessionDisplayOrder';
import { isSessionArchived } from '@/sync/sessionArchive';
import { rigMetadataFixture } from '@/sync/__testdata__/rigMetadata';

const workspaceId = 'da58a731-14f3-4dd1-a6c3-cf832eaf3508';
function session(id: string, marker?: Record<string, unknown>): Session {
    return { id, active: false, createdAt: 1, updatedAt: 1,
        metadata: { path: '/persistent/assistant', host: 'host-without-native-machine',
            summary: { text: id, updatedAt: 1 }, ...(marker ? { testloopDots: marker } : {}) } } as Session;
}
function row(value: Session): SessionRowData {
    return { id: value.id, name: value.id, machineId: value.metadata?.machineId ?? null,
        ...(testloopDotsKind(value) ? { testloopDotsKind: testloopDotsKind(value)! } : {}),
        path: value.metadata?.path ?? null, active: false, archived: false, hasUnread: true,
        machineOffline: false, lastActivityAt: 1, createdAt: 1,
        projectName: null, workspaceName: null } as SessionRowData;
}
const workspace = session('workspace', { schemaVersion: 1, kind: 'workspace', workspaceId });
const dot = session('dot', { schemaVersion: 1, kind: 'dot', workspaceId,
    workspaceSessionId: 'workspace', dotId: '11909737-fb01-4dbb-9bf0-d6cf344e853d' });

describe('Dots presentation does not imply an unknown development machine', () => {
    it('keeps valid machine-less Dot metadata out of path/project machine grouping', () => {
        const groups = buildPathProjectGroups([workspace, dot], row, () => false, 'happy');
        const rows = buildProjectHomeRows({ data: groups.map(project => ({ type: 'project', source: 'happy', project })),
            machines: [], unknownMachineText: '未知', expanded: {}, labels: { bots: 'Bots', projects: 'Projects' } });
        expect(rows.filter(item => item.type === 'machine')).toEqual([]);
        expect(groups).toEqual([]);
    });
    it('preserves a genuinely unknown legacy machine and invalid Dot metadata in its original project group', () => {
        const ordinary = session('ordinary');
        const invalid = session('invalid-marker', { schemaVersion: 1, kind: 'dot', workspaceId: 'bad' });
        const groups = buildPathProjectGroups([ordinary, invalid], row, () => false, 'happy');
        expect(groups).toHaveLength(1);
        expect(groups[0].machineId).toBeNull();
        expect(groups[0].workspaces[0].sessions.map(s => s.id)).toEqual(['ordinary', 'invalid-marker']);
    });
    it('only builds rows for actual Dots while retaining native presence and unread state', () => {
        const group = buildTestloopDotsListItem([dot, workspace, session('ordinary')], row)!;
        expect(group.type).toBe('dots');
        expect(group.sessions.map(s => s.id)).toEqual(['dot']);
        expect(group.sessions.map(s => s.testloopDotsKind)).toEqual(['dot']);
        expect(group.sessions.filter(s => s.testloopDotsKind === 'dot')).toHaveLength(1);
        expect(group.sessions.every(s => s.hasUnread && !s.active && !s.machineOffline)).toBe(true);
    });
    it('retains an empty header without ever constructing a workspace row', () => {
        const group = buildTestloopDotsListItem([workspace], () => { throw Error('unexpected chat'); });
        expect(group).toEqual({ type: 'dots', sessions: [] });
    });
    it('leaves real machine projects beside the independent Dots group', () => {
        const group = buildTestloopDotsListItem([dot, workspace], row)!;
        const ordinary = session('project-chat');
        ordinary.metadata!.machineId = 'real-machine';
        const projects = buildPathProjectGroups([workspace, dot, ordinary], row, () => false, 'happy');
        const input = [group, ...projects.map(project => ({ type: 'project' as const, source: 'happy' as const, project }))];
        const rows = buildProjectHomeRows({ data: input, machines: [{ id: 'real-machine', metadata: { displayName: '开发电脑' } }],
            unknownMachineText: '未知', expanded: {}, labels: { bots: 'Bots', projects: 'Projects' } });
        expect(rows[0]).toEqual(group);
        expect(rows.filter(item => item.type === 'machine')).toEqual([{ type: 'machine', machineId: 'real-machine', machineName: '开发电脑' }]);
        expect(getSessionShortcutIdsInDisplayOrder(input, [], '未知')).toEqual(['dot', 'project-chat']);
    });
    it('keeps Dot identity in flat rows and preserves original row references for actions and selection', () => {
        const group = buildTestloopDotsListItem([dot, workspace], row)!;
        const rows = buildFlatSessionRows([group], { sortByActivity: true });
        expect(rows).toHaveLength(1);
        expect(rows.find(r => r.session.id === 'dot')!.session).toBe(group.sessions.find(s => s.id === 'dot'));
        expect(toFlatSessionRow(group.sessions[0])).toMatchObject({ projectName: 'Dot 专属对话', workspaceName: null });
    });
    it('omits explicitly archived workspaces and Dots from the active sidebar group while keeping inactive ones visible', () => {
        const archivedWs = { ...workspace, id: 'ws-archived', metadata: { ...workspace.metadata!, lifecycleState: 'archived' as const } };
        const archivedDot = { ...dot, id: 'dot-archived', metadata: { ...dot.metadata!, lifecycleState: 'archived' as const } };
        const group = buildTestloopDotsListItem([workspace, dot, archivedWs, archivedDot], row)!;
        expect(group.sessions.map(s => s.id)).toEqual(['dot']);
        expect(buildTestloopDotsListItem([archivedWs, archivedDot], row)).toBeNull();
    });
    it('excludes workspace before ordering Dots by lastActivityAt descending then id', () => {
        const dotOld = session('dot-old', { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace', dotId: '11909737-fb01-4dbb-9bf0-d6cf344e8531' });
        const dotNew = session('dot-new', { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace', dotId: '11909737-fb01-4dbb-9bf0-d6cf344e8532' });
        const dotTieA = session('dot-tie-a', { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace', dotId: '11909737-fb01-4dbb-9bf0-d6cf344e8533' });
        const dotTieB = session('dot-tie-b', { schemaVersion: 1, kind: 'dot', workspaceId, workspaceSessionId: 'workspace', dotId: '11909737-fb01-4dbb-9bf0-d6cf344e8534' });
        const stamps: Record<string, number> = { workspace: 100, 'dot-old': 200, 'dot-new': 900, 'dot-tie-a': 500, 'dot-tie-b': 500 };
        const group = buildTestloopDotsListItem(
            [dotOld, dotTieB, dotNew, workspace, dotTieA],
            value => ({ ...row(value), lastActivityAt: stamps[value.id] }),
        )!;
        expect(group.sessions.map(s => s.id)).toEqual(['dot-new', 'dot-tie-a', 'dot-tie-b', 'dot-old']);
    });
});


describe('session-list archive admission for hosted Dots', () => {
    it.each([['workspace', workspace], ['Dot', dot]] as const)('keeps an inactive %s visible without a native heartbeat', (_name, value) => {
        expect(value.active).toBe(false);
        expect(isSessionArchived(value, new Set())).toBe(false);
    });
    it.each([['workspace', workspace], ['Dot', dot]] as const)('still applies explicit and optimistic user archive to a %s', (_name, value) => {
        const archived = { ...value, metadata: { ...value.metadata!, lifecycleState: 'archived' as const } };
        expect(isSessionArchived(archived, new Set())).toBe(true);
        expect(isSessionArchived(value, new Set([value.id]))).toBe(true);
    });
    it('preserves the legacy Happy, Rig and invalid-marker archive rules', () => {
        const ordinary = session('ordinary-inactive');
        expect(isSessionArchived(ordinary, new Set())).toBe(true);
        expect(isSessionArchived({ ...ordinary, active: true }, new Set())).toBe(false);
        const invalid = session('invalid-dot', { schemaVersion: 1, kind: 'dot', workspaceId: 'invalid' });
        expect(isSessionArchived(invalid, new Set())).toBe(true);
        const rig = { ...session('disconnected-rig'), metadata: { ...rigMetadataFixture } };
        expect(isSessionArchived(rig, new Set())).toBe(false);
        expect(isSessionArchived(rig, new Set([rig.id]))).toBe(true);
        expect(isSessionArchived({ ...rig, metadata: { ...rig.metadata, lifecycleState: 'archived' } }, new Set())).toBe(true);
    });
    it('admits inactive workspace and Dot through the real archive predicate before building the visible directory', () => {
        const visible = [workspace, dot, session('ended-cli')].filter(value => !isSessionArchived(value, new Set()));
        const group = buildTestloopDotsListItem(visible, row)!;
        expect(group).not.toBeNull();
        expect(group.sessions.map(value => value.id)).toEqual(['dot']);
        expect(group.sessions.every(value => !value.active)).toBe(true);
    });
});
