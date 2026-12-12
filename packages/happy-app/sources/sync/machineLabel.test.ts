import { expect, it } from 'vitest';
import { machineLabels } from './machineLabel';

it('resolves only current account metadata, with explicit fallbacks and no repeated ID', () => {
    const id = 'daeef0e8-9e80-4c74-a39f-a44262e75789';
    const current = machineLabels([{ id, metadata: { displayName: '  MiniNeo  ', host: 'local' } }]);
    expect(current(id, 'Worker')).toBe('MiniNeo · daeef0e8');
    expect(machineLabels([{ id, metadata: { displayName: ' ', host: 'local' } }])(id, 'Worker')).toBe('local · daeef0e8');
    const other = machineLabels([]);
    expect(other(id, 'Worker')).toBe('Worker · daeef0e8');
    for (const name of [id, 'daeef0e8', '', '  ', undefined]) expect(other(id, name)).toBe('daeef0e8');
    expect(other('local', 'local')).toBe('local');
});
