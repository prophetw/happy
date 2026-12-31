import { describe, expect, it } from 'vitest';
import type { MachineMetadata } from './storageTypes';
import { AUTO_EFFORT, sessionModelOptions } from './sessionModelOptions';

const machine = (currentCode: string | null, ...models: string[]) => ({
    codexModels: { currentCode, options: models.map(code => ({
        code, value: code, thinkingLevels: code === 'next' ? ['quick', 'deep'] : ['quick'],
    })) },
} as MachineMetadata);
const first = machine('next', 'next', 'other');
const pinned = { agent: 'codex', defaultModel: 'next', defaultEffort: 'deep', hiddenModels: [], hiddenEfforts: {} };

describe('account model preferences on ordinary launches', () => {
    it('leaves both native defaults to the executor and reads new levels from the selected machine', () => {
        const result = sessionModelOptions('codex', first);
        expect(result).toMatchObject({ key: 'default', effortKey: AUTO_EFFORT, error: undefined });
        expect(result.efforts.map(row => row.key)).toEqual([AUTO_EFFORT, 'quick', 'deep']);
        expect(sessionModelOptions('codex', machine('other', 'other')).efforts.map(row => row.key)).toEqual([AUTO_EFFORT, 'quick']);
    });
    it('blocks a missing native default without picking the first row, but permits an explicit model', () => {
        const unknown = machine(null, 'next');
        expect(sessionModelOptions('codex', unknown).error).toMatch(/默认模型.*Agents/);
        expect(sessionModelOptions('codex', unknown, pinned).error).toBeUndefined();
    });
    it('never rewrites a saved model when switching machines, when hidden, or while offline', () => {
        expect(sessionModelOptions('codex', machine('other', 'other'), pinned).error).toMatch(/next.*Agents/);
        expect(sessionModelOptions('codex', first, { ...pinned, hiddenModels: ['next'] }).error).toMatch(/next/);
        expect(sessionModelOptions('codex', null, pinned).error).toMatch(/next/);
        expect(sessionModelOptions('codex', first, pinned)).toMatchObject({ key: 'next', effortKey: 'deep', error: undefined });
    });
    it('merges current fields independently and refuses an incompatible saved effort', () => {
        expect(sessionModelOptions('codex', first, pinned, { effortLevel: 'quick' })).toMatchObject({ key: 'next', effortKey: 'quick' });
        expect(sessionModelOptions('codex', first, pinned, { modelMode: 'other' }).error).toMatch(/deep.*Agents/);
        expect(sessionModelOptions('codex', first, pinned, { modelMode: 'other', effortLevel: AUTO_EFFORT }).error).toBeUndefined();
        expect(sessionModelOptions('codex', first, pinned, { modelMode: 'gone' }).error).toMatch(/gone.*Agents/);
        expect(sessionModelOptions('codex', first, pinned, { effortLevel: 'gone' }).error).toMatch(/gone.*Agents/);
    });
});
