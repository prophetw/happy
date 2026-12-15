// Operator preview only. Owner remains the only authority to reclaim a workspace.
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const id = value => /^[a-f0-9]{64}$/.test(value);
function directory(path) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || realpathSync(path) !== path || stat.uid !== process.getuid()) throw Error('目录身份无法核实');
    return [stat.dev, stat.ino, stat.ctimeMs].join('/');
}

export function queueEvidence(state, key) {
    const w = state.workspaces.find(item => item.id === key);
    if (!w) return { reasons: ['缺少工作区绑定'] };
    const tasks = state.tasks.filter(t => t.workspaceID === key);
    const reasons = [];
    if (!tasks.length || tasks.some(t => !['completed','cancelled','failed'].includes(t.state) || !t.finishedAt))
        reasons.push('任务终态未确认');
    if (tasks.some(t => t.sleepLease)) reasons.push('存在休眠租约');
    if (tasks.some(t => t.state !== 'completed' || !t.reportDigest)) reasons.push('交付未确认');
    if (w.retirement || w.closeoutHeld || w.stage !== 'ready') reasons.push('工作区已退休或交接中');
    if (state.workspaces.some(other => other.id !== key && !other.retirement &&
        (other.cwd === w.cwd || other.temporaryDirectory === w.temporaryDirectory ||
        (w.sessionID && w.sessionID === other.sessionID)))) reasons.push('共享目录或会话');
    if (!w.permanentReclaim) reasons.push('缺少永久回收登记');
    return { reasons, count: tasks.length, binding: w.fingerprint, path: w.temporaryDirectory,
        cwd: w.cwd, mode: w.execution.mode, revision: tasks.map(t => [t.id, t.state, t.reportDigest]) };
}

export function reviewTask(queue, key) {
    if (!id(key)) throw Error('工作区编号无效');
    const root = queue.directory;
    directory(root);
    directory(join(root, 'workspace-locks'));
    const fd = openSync(join(root, 'workspace-locks', key), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        const file = fstatSync(fd);
        if (!file.isFile() || (file.mode & 0o077) || file.nlink !== 1 || file.uid !== process.getuid()
            || spawnSync('flock', ['-sn', '3'], { stdio: ['ignore','ignore','ignore',fd] }).status !== 0)
            throw Error('工作区锁忙或无法核实');
        const read = () => queue.transaction(state => queueEvidence(state, key), true);
        const first = read(), reasons = [...first.reasons];
        const path = join(root, 'temporary', key);
        if (first.path !== path) return { action: '保留', reasons: [...reasons, '无独立临时区绑定'] };
        const identity = directory(path);
        const entries = readdirSync(path);
        const git = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
            '-c', 'core.hooksPath=/dev/null', '-C', first.cwd, ...args],
            { encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 8000 }).trim();
        if (!reasons.length) {
            try {
                directory(first.cwd);
                if (first.mode !== 'worktree' || git('rev-parse','--show-toplevel') !== first.cwd
                    || git('status','--porcelain=v1','-uall','--ignored') ||
                    git('rev-list','--count','refs/heads/main..HEAD') !== '0') reasons.push('工作区可能有独有成果');
            } catch { reasons.push('Git 证据不完整'); }
        }
        if (identity !== directory(path) || JSON.stringify(first) !== JSON.stringify(read())) reasons.push('检查期间状态变化');
        if (!reasons.length) reasons.push('由 Owner 复核远端合入、授权、活动进程、挂载及恢复引用');
        return { action: '保留', reasons, entries: entries.length,
            fixtures: entries.filter(name => name.startsWith('testloop-web-tasks-')).length,
            caches: entries.filter(name => /^(metro-cache|node-compile-cache|metro-file-map-[a-f0-9-]+)$/.test(name)).length };
    } finally { closeSync(fd); }
}

export function reviewArchives(base) {
    directory(base);
    return readdirSync(base).sort().filter(id).map(operation => {
        const root = join(base, operation);
        const row = { operation, action: '保护原恢复资料', releasedBytes: 0 };
        try {
            const original = directory(root);
            const parts = ['checkout', 'temporary'].map(name => join(root, name))
                .filter(path => lstatSync(path, { throwIfNoEntry: false }));
            for (const part of parts) directory(part);
            if (!parts.length) {
                row.issue = readdirSync(root).length ? '仅有元数据，恢复范围待核实' : '空目录，未确认归档';
                return row;
            }
            if (!lstatSync(join(root, 'RECOVERY.txt'), { throwIfNoEntry: false })?.isFile())
                row.issue = '缺少恢复说明';
            // One traversal for the pair. Do not count hardlinks twice.
            const sizes = execFileSync('du', ['-B1', '-sx', '--', ...parts], { timeout: 30000, encoding: 'utf8' })
                .trim().split('\n').map(line => Number(line.split('\t')[0]));
            if (original !== directory(root)) throw Error();
            row.allocatedBytes = sizes.reduce((total, size) => total + size, 0);
        } catch { row.issue = '归档不完整或读取期间发生变化'; }
        return row;
    });
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
    const [machine, key] = process.argv.slice(2);
    const state = join(homedir(), '.local/state');
    try {
        if (machine === 'archives' && !key) {
            console.log(JSON.stringify(reviewArchives(join(state, 'happy-workspace-owner/requested-reclamation'))));
        } else {
            if (!id(machine) || !id(key)) throw Error('需要机器目录编号和工作区编号，或 archives');
            const { TaskQueue } = await import('../packages/happy-agent/dist/automation/rest/index.mjs');
            const queue = new TaskQueue(join(state, 'happy-control/machines', machine), {}, { readOnly: true });
            console.log(JSON.stringify(reviewTask(queue, key)));
        }
    } catch (error) {
        console.error('保留待核实', error.code || error.message);
        process.exitCode = 1;
    }
}
