import { afterEach, describe, expect, it } from 'vitest';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeModeHistoryIdle, codeModeHistoryPosition } from './codeModeSleep';

const directories: string[] = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const exec = { type: 'custom_tool_call', name: 'exec', call_id: 'exec-1' };
const output = (type: string, call_id: string, status: string) => ({
    type, call_id, output: [{ type: 'input_text', text: status + '\nWall time 0.1 seconds\nOutput:\n' }],
});
const rows = (...items: Array<Record<string, unknown>>) =>
    items.map(payload => JSON.stringify({ type: 'response_item', payload }) + '\n').join('');

async function fixture(history: string) {
    const dir = await mkdtemp(join(tmpdir(), 'happy-code-mode-sleep-'));
    directories.push(dir);
    const path = join(dir, 'rollout.jsonl');
    await writeFile(path, history);
    return path;
}

describe('Code Mode sleep readiness', () => {
    it('declines an unresolved exec and a cell yielded across turns, then accepts its terminal wait', async () => {
        const path = await fixture(rows(exec));
        expect(await codeModeHistoryIdle(path)).toBe(false);
        await appendFile(path, rows(output('custom_tool_call_output', 'exec-1', 'Script running with cell ID cell-1')));
        expect(await codeModeHistoryIdle(path)).toBe(false);
        expect(await codeModeHistoryIdle(path, undefined, { allowOrphanedYieldedCells: true })).toBe(true);
        await appendFile(path, rows(
            { type: 'function_call', name: 'wait', arguments: '{"cell_id":"cell-1"}', call_id: 'wait-1' },
            output('function_call_output', 'wait-1', 'Script terminated'),
        ));
        expect(await codeModeHistoryIdle(path)).toBe(true);
    });

    it('checks only new calls after a native resume and declines an unrecognized result', async () => {
        const path = await fixture(rows(exec, output('custom_tool_call_output', 'exec-1', 'Script running with cell ID old')));
        const resumed = await codeModeHistoryPosition(path);
        await appendFile(path, rows(exec, output('custom_tool_call_output', 'exec-1', 'Script completed')));
        expect(await codeModeHistoryIdle(path, resumed)).toBe(true);
        await appendFile(path, rows(exec, output('custom_tool_call_output', 'exec-1', 'Unknown status')));
        expect(await codeModeHistoryIdle(path, resumed)).toBe(false);
        expect(await codeModeHistoryIdle(path, resumed, { allowOrphanedYieldedCells: true })).toBe(false);
    });

    it('does not let the orphaned-cell fallback hide unfinished calls or damaged history', async () => {
        const options = { allowOrphanedYieldedCells: true };
        const path = await fixture(rows(exec));
        expect(await codeModeHistoryIdle(path, undefined, options)).toBe(false);
        await appendFile(path, rows(output('custom_tool_call_output', 'exec-1', 'Script running with cell ID cell-1')));
        expect(await codeModeHistoryIdle(path, undefined, options)).toBe(true);
        await appendFile(path, rows({ type: 'function_call', name: 'wait', arguments: '{"cell_id":"cell-1"}', call_id: 'wait-1' }));
        expect(await codeModeHistoryIdle(path, undefined, options)).toBe(false);

        const damaged = await fixture('{not-json}\n');
        expect(await codeModeHistoryIdle(damaged, undefined, options)).toBe(false);
    });
});
