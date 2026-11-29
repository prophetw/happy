import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Forward the real Codex stdio unchanged and record process identity and the
// conversation RPCs. The model and filesystem isolation are set by the test.
const args = process.argv.slice(2);
assert.deepEqual(args, ['app-server', '--listen', 'stdio://']);
const backend = spawn(process.env.HAPPY_SLEEP_CODEX_BINARY, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const threads = new Map();
const trace = entry => appendFileSync(process.env.HAPPY_SLEEP_NATIVE_TRACE, JSON.stringify({
    pid: backend.pid, wrapperPid: process.pid, runnerPid: process.ppid, ...entry,
}) + '\n');
trace({ method: 'app-server' });

createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'thread/start' || method === 'thread/resume') {
        threads.set(id, method);
        trace({ method, threadId: params.threadId });
    } else if (method === 'turn/start') {
        trace({ method, threadId: params.threadId, prompt: params.input.find(item => item.type === 'text')?.text?.split('\n')[0] });
    }
    backend.stdin.write(line + '\n');
}).on('close', () => backend.stdin.end());
backend.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error; });
createInterface({ input: backend.stdout }).on('line', line => {
    const { id, result, error } = JSON.parse(line);
    const method = threads.get(id);
    if (method) {
        threads.delete(id);
        trace({ method: `${method}-result`, threadId: result?.thread?.id, error: error?.message });
    }
    process.stdout.write(line + '\n');
});

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => backend.kill(signal));
backend.on('close', code => {
    process.stdin.pause();
    process.stdout.end(() => process.exit(code ?? 0));
});
