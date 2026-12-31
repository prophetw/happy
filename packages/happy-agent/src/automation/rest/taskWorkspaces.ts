import type { WorkspaceAdmission } from '@slopus/happy-wire';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync, constants, openSync, closeSync, fstatSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { release, tmpdir, userInfo } from 'node:os';
import { promisify } from 'node:util';
import { hash } from '../journal';
import { canonicalBody } from './auth';
import { ApiError } from './schema';
import { acquireWin32FileLock, privateDirectory } from './privateFs';
import { cooperativeCheckoutResource, TaskQueue, type Workspace, type Resource } from './taskQueue';
import { rememberWorkspaceIdentity } from './workspaceIdentity';
import { reclaimRecord, rememberReclaimCreation } from './workspaceReclaimState';
import { readReclaimRequest, reclaimRequestFenced } from './workspaceReclaimRequests';
import { workspaceIdleCloseFenced } from './workspaceIdleProof';
import { checkoutDigest, objectID, executionSchema, storedExecutionSchema, retiredExecutionError, restrictedExecution, type Execution } from './execution';

const gitEnvironment = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });

const git = (cwd: string, args: string[]) => execFileSync('git', ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-C', cwd, ...args], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: gitEnvironment(),
}).trim();
/** A query whose non-zero exit is itself an answer, e.g. a detached HEAD. */
const gitOptional = (cwd: string, args: string[]) => { try { return git(cwd, args); } catch { return null; } };

export function canonicalRepository(root: string): string {
    if (realpathSync(root) !== root) throw new ApiError('PROJECT_PATH_CHANGED',403);
    try { return realpathSync(resolve(root,git(root,['rev-parse','--git-common-dir']))); }
    catch { return root; } // Non-Git projects share their canonical directory.
}

/** No checkout holds the machine queue lock or blocks the worker event loop.
 * The per-workspace flock is inherited by Git, so parent death cannot permit
 * a second checkout while the original Git process is still running.
 */
export async function workspaceGit(cwd: string, args: string[], lockFD?: number, timeoutMs = 30_000, indexFile?:string,
    options: { isolatedConfig?: boolean; input?: string; onStdout?: () => void } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
        const stdio = [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] as ('ignore' | 'pipe' | number)[];
        if (lockFD !== undefined && process.platform !== 'win32') stdio.push(lockFD);
        const child = spawn('git', ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','gc.auto=0','-c','maintenance.auto=false','-C',cwd,...args], { stdio,
            detached: process.platform !== 'win32', windowsHide: true, env: {...gitEnvironment(),...(indexFile?{GIT_INDEX_FILE:indexFile}:{}),
                ...(options.isolatedConfig ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } : {})} });
        child.stdin?.on('error', () => { /* Process exit is handled below. */ });
        child.stdin?.end(options.input);
        let output = '', bytes = 0, timedOut = false;
        let killTimer:ReturnType<typeof setTimeout>|undefined;
        child.stdout?.on('data', data => {
            if (options.onStdout) return options.onStdout();
            bytes += data.length;
            if (bytes <= 1024*1024) output += data;
        });
        child.stderr?.on('data', data => { bytes += data.length; });
        const stop=(signal:NodeJS.Signals)=>{if(child.pid)try{if(process.platform==='win32')child.kill(signal);else process.kill(-child.pid,signal);}catch {/* Already exited. */}};
        const timer = setTimeout(() => { timedOut = true;stop('SIGTERM');killTimer=setTimeout(()=>stop('SIGKILL'),750); },timeoutMs);
        const clearTimers=()=>{clearTimeout(timer);clearTimeout(killTimer);};
        child.once('error', () => { clearTimers(); reject(new ApiError('WORKTREE_PREPARATION_UNCONFIRMED',503)); });
        child.once('close', code => { clearTimers(); code === 0 && !timedOut && bytes <= 1024*1024 ? resolve(output.trim()) : reject(new ApiError('WORKTREE_PREPARATION_UNCONFIRMED',503)); });
    });
}
const win32WorkspaceLocks = new Map<number, () => void>();
let nextWin32WorkspaceLockId = -1;

export function releaseWorkspaceLock(fd: number): void {
    const winRelease = win32WorkspaceLocks.get(fd);
    if (winRelease) {
        win32WorkspaceLocks.delete(fd);
        winRelease();
        return;
    }
    closeSync(fd);
}

export async function workspaceLock(directory: string, id: string, shared = false): Promise<number> {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new ApiError('WORKTREE_NOT_MANAGED');
    const locks = join(directory,'workspace-locks'); privateDirectory(locks,true);
    if (process.platform === 'win32') {
        try {
            const release = await acquireWin32FileLock(join(locks, `${id}.win`), 30000);
            const handle = nextWin32WorkspaceLockId--;
            win32WorkspaceLocks.set(handle, release);
            return handle;
        } catch {
            throw new ApiError('WORKTREE_PREPARATION_UNCONFIRMED', 503);
        }
    }
    const fd = openSync(join(locks,id),constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
    try {
        const stat=fstatSync(fd);if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077))throw new ApiError('WORKTREE_PREPARATION_UNCONFIRMED',503);
        await new Promise<void>((resolve,reject) => {
            const child = spawn('flock',[shared?'--shared':'--exclusive','--timeout','30','3'],{stdio:['ignore','ignore','ignore',fd]});
            child.once('error',()=>reject(new ApiError('WORKTREE_PREPARATION_UNCONFIRMED',503)));
            child.once('close',code=>code===0?resolve():reject(new ApiError('WORKTREE_PREPARATION_UNCONFIRMED',503)));
        });
        return fd;
    } catch(e) {closeSync(fd);throw e;}
}
const gitAsync = workspaceGit;
// An in-process worker RPC enters the daemon launch guard in the same async
// context. Independent calls and the workspace owner still contend on flock.
type LaunchLease = { directory: string; id: string; fd: number; users: number };
const workerLease = new AsyncLocalStorage<LaunchLease>();
async function useLaunchLease<T>(lease: LaunchLease, action: () => Promise<T>) {
    lease.users++;
    try { return await action(); }
    finally { if (--lease.users === 0) releaseWorkspaceLock(lease.fd); }
}
/** A project checkout can have several Dot workspaces. Fence only this physical directory during a local fast-forward. */
export const checkoutAccessID = (directory:string) => hash('checkout-access:v1:'+directory);

export async function withWorkspaceAccess<T>(queue: TaskQueue, id: string, action: () => Promise<T>, forLaunch = false): Promise<T> {
    const fd = await workspaceLock(queue.directory,id);
    const lease = { directory: resolve(queue.directory), id, fd, users: 0 };
    return useLaunchLease(lease, async () => {
        const w = queue.transaction((s, cold) => s.workspaces.find(w => w.id === id) ?? cold!.workspace(id), true);
        if (!w) throw new ApiError('WORKTREE_NOT_MANAGED');
        if(w.retirement)throw new ApiError(w.retirement.phase==='retired'?'WORKSPACE_RETIRED':'WORKSPACE_RETIRING',409);
        // The caller verified the checkout before entering the transport. The lease
        // prevents an owner retirement between that verification and the RPC; no
        // extra Git traversal is added to each worker status poll.
        if(w.testCleanup !== 'removed' && realpathSync(w.cwd)!==w.cwd)throw new ApiError('PROJECT_PATH_CHANGED',403);
        const run = () => forLaunch ? workerLease.run(lease, action) : action();
        const directory=w.execution.mode==='inspect' && w.execution.source==='checkout' ? w.root : w.cwd;
        if (directory!==w.root && w.execution.candidate?.kind!=='checkout') return run();
        const checkout = await workspaceLock(queue.directory,checkoutAccessID(directory),true);
        try { return await run(); } finally { releaseWorkspaceLock(checkout); }
    });
}

function commitTree(root: string, commit: string) {
    if (gitOptional(root, ['cat-file', '-t', commit]) !== 'commit') throw new ApiError('CANDIDATE_UNAVAILABLE', 409);
    const tree = gitOptional(root, ['rev-parse', '--verify', `${commit}^{tree}`]);
    if (!objectID.safeParse(tree).success || gitOptional(root, ['cat-file', '-t', tree!]) !== 'tree') throw new ApiError('CANDIDATE_UNAVAILABLE', 409);
    return tree!;
}

/** Same version identity as the native project report, including untracked files. */
const candidateScript = String.raw`
import hashlib,json,os,stat,subprocess
root=os.fsencode(os.getcwd())
git=['git','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null']
if subprocess.check_output(git+['rev-parse','--show-toplevel']).rstrip(b'\n')!=root: raise RuntimeError('checkout_root_changed')
head=subprocess.check_output(git+['rev-parse','HEAD']).strip().decode('ascii')
names=sorted(set(subprocess.check_output(git+['ls-files','--cached','--others','--exclude-standard','-z']).split(b'\0'))-{b''})
rows=[]
for name in names:
 if any(p in (b'.git',b'.env') or p.startswith(b'.env.') for p in name.split(b'/')): continue
 parent=os.path.dirname(os.path.join(root,name))
 if os.path.realpath(parent)!=parent: raise RuntimeError('checkout_path_changed')
 try: info=os.lstat(name)
 except FileNotFoundError: rows.append([name.hex(),'missing']);continue
 if stat.S_ISREG(info.st_mode):
  digest=hashlib.sha256()
  with os.fdopen(os.open(name,os.O_RDONLY|os.O_NOFOLLOW),'rb') as f:
   for chunk in iter(lambda:f.read(1048576),b''): digest.update(chunk)
  value=digest.hexdigest()
  kind='file'
 elif stat.S_ISLNK(info.st_mode): value=hashlib.sha256(os.readlink(name)).hexdigest();kind='symlink'
 else: raise RuntimeError('unsupported_candidate_file')
 rows.append([name.hex(),kind,bool(info.st_mode&0o111),value])
value=json.dumps({'head':head,'files':rows},ensure_ascii=True,separators=(',',':')).encode('ascii')
print('sha256:'+hashlib.sha256(value).hexdigest())
`;
const exec = promisify(execFile);
export async function checkoutVersion(cwd: string) {
    try {
        const { stdout } = await exec('python3', ['-c', candidateScript], { cwd, env: gitEnvironment(), timeout: 30000, maxBuffer: 1024 });
        return checkoutDigest.parse(stdout.trim());
    } catch { throw new ApiError('CANDIDATE_UNAVAILABLE', 409); }
}

export async function verifyReviewCandidate(w: Workspace) {
    const candidate = w.execution.candidate;
    let checked: ReturnType<typeof verifyWorkspace>;
    try { checked = verifyWorkspace(w); }
    catch (error) {
        if (candidate && !(error instanceof ApiError)) throw new ApiError('CANDIDATE_UNAVAILABLE', 409);
        if (candidate && error instanceof ApiError && ['WORKTREE_BINDING_CHANGED', 'PROJECT_PATH_CHANGED'].includes(error.code)) throw new ApiError('CANDIDATE_CHANGED', 409);
        throw error;
    }
    if (candidate?.kind === 'checkout' && await checkoutVersion(w.cwd) !== candidate.digest) throw new ApiError('CANDIDATE_CHANGED', 409);
    if (candidate?.kind === 'test' && await gitAsync(w.cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) throw new ApiError('CANDIDATE_CHANGED', 409);
    return checked;
}

/** The caller independently confirmed exit. Remove only the exact clean detached checkout. */
export async function finishTestCheckout(queue: TaskQueue, workspace: Workspace) {
    const fd = await workspaceLock(queue.directory, workspace.id);
    try {
        const current = queue.transaction(s => s.workspaces.find(w => w.id === workspace.id), true);
        if (!current || current.testCleanup || current.cwd !== join(queue.directory, 'worktrees', current.id)
            || current.execution.candidate?.kind !== 'test' || current.sessionID !== workspace.sessionID) return;
        const save = (result: Workspace['testCleanup']) => queue.transaction(s => { s.workspaces.find(w => w.id === current.id)!.testCleanup = result; });
        if (!existsSync(current.cwd)) {
            const registered = await gitAsync(current.root, ['worktree', 'list', '--porcelain', '-z'], fd);
            if (!registered.split('\0').includes(`worktree ${current.cwd}`)) save('removed');
            else save('retained');
            return;
        }
        try {
            verifyWorkspace(current);
            if (await gitAsync(current.cwd, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored'], fd)) { save('retained'); return; }
            await gitAsync(current.root, ['worktree', 'remove', '--', current.cwd], fd);
        } catch { save('retained'); return; }
        save('removed');
    } finally { releaseWorkspaceLock(fd); }
}

/** Coordinate direct Happy starts/resumes with the Owner's final Git action. */
export async function withManagedWorkspaceLaunch<T>(directory: string, launch: () => Promise<T>,
    machines = join(userInfo().homedir,'.local/state/happy-control/machines')):Promise<T> {
    let target = resolve(directory);
    try { target=realpathSync(target); } catch { /* A reclaimed path still needs its fence checked. */ }
    const [machine, kind, id] = relative(machines,target).split(/[\\/]/);
    if (kind!=='worktrees' || !/^[a-f0-9]{64}$/.test(machine) || !/^[a-f0-9]{64}$/.test(id)) return launch();
    const queueDirectory=resolve(machines,machine);
    if (!existsSync(queueDirectory)) return launch();
    const held = workerLease.getStore();
    const lease = held && held.users > 0 && held.directory === queueDirectory && held.id === id
        ? held : { directory: queueDirectory, id, fd: await workspaceLock(queueDirectory, id), users: 0 };
    return useLaunchLease(lease, async () => {
        const queue=new TaskQueue(queueDirectory,{}, {readOnly:true});
        const workspace=queue.transaction((state, cold)=>state.workspaces.find(w=>w.id===id) ?? cold!.workspace(id),true);
        if (!workspace || (!reclaimRecord(queueDirectory,workspace) && !readReclaimRequest(queueDirectory,id))) return await launch();
        if (workspace.retirement) throw new ApiError(workspace.retirement.phase==='retired'?'WORKSPACE_RETIRED':'WORKSPACE_RETIRING',409);
        if (reclaimRequestFenced(queueDirectory,id)) throw new ApiError('WORKSPACE_RECLAIM_REQUESTED',409);
        if (workspaceIdleCloseFenced(queueDirectory,id)) throw new ApiError('WORKSPACE_IDLE_CLOSE_PENDING',409);
        return await launch();
    });
}

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
// All three values come from the local Worker and its validated session, never the assignment.
export function executionIdentity(name: string, cwd: string) {
    const runtime = process.platform === 'linux' && /microsoft/i.test(release())
        ? (/WSL2/i.test(release()) ? 'Linux / WSL2' : 'Linux / WSL') : process.platform;
    return '\n\n【Worker 执行环境】' + JSON.stringify({ 逻辑机器: name, 运行环境: runtime, 工作目录: cwd })
        + '。这是本次执行机，任务提及的服务器或传输目标须另行核对，不据此取得权限。'
        + '用户明确限制优先于附加指引。禁工具或仅凭已有信息时不查随记、不运行命令。禁 Shell 时不执行命令，允许的只读操作仍按需进行。';
}

export function checkoutInstructionFor(platform: NodeJS.Platform) {
    // The Windows personal workspace also handles ordinary file reads outside Git.
    const start = platform === 'win32'
        ? '只读任务只做用户要求的操作，不额外运行 Git 或检查无关文件。需要修改仓库文件时，先看 Git 状态和目标文件现有差异。'
        : '仅当获准修改仓库时，开工先看 Git 状态和目标文件现有差异。';
    return '\n\n【共享目录协作规则】' + start + '已有暂存、未暂存和未跟踪内容不是本任务的。不要 reset、restore、stash、clean 或擅自切分支，不覆盖无法区分归属的修改。写前重新读取目标内容；与他人的修改重叠或目标内容在执行中变化且无法区分时，保留现场并报告冲突。只有原任务授权提交时才提交；检查待提交差异，只提交本任务的改动，不用 git add -A，不整包提交共享暂存区。一个文件里混有他人的修改且无法可靠拆分时，保留修改并报告，不提交该文件。';
}
export const preserveCheckoutInstruction = checkoutInstructionFor(process.platform);
export const TASK_CLOSEOUT_INSTRUCTION_HEADER = '【任务收尾回报】';
export const taskCloseoutInstruction = '\n\n【任务收尾回报】任务结束时直接给出精简最终答复（普通任务建议500字内，复杂任务建议1500字内；长度为软目标，不得据此砍掉必要正文或省掉真实错误、失败与限制）。优先写：结论、实际改动、关键证据/提交与部署、未完成或未验证项、必要链接及本地验收步骤；省略过程日志、大段代码和重复表格。用户有明确格式或详细报告要求时优先遵从；过程细节留在当前会话，仅在确有必要且获授权时保存独立文档并附链接。若有需交付的成品图（含已上传图床或报告中引用的验收截图），在本轮结束前逐张运行 happy deliver <path>（PNG/JPEG/GIF/WebP，小于 10 MB），等确认后仍给文字回报；确认后会自动出现在任务报告及对应 Dot 文件列表。如需外部图床链接可保留原图床上传与文字链接，但仅贴外链不会自动进入 Dot 文件列表；同轮重复交付同图会自动去重，不要交付用户输入或过程截图，失败请如实说明。';
export function appendTaskCloseoutInstruction(text: string, options?: { skip?: boolean }): string {
    if (options?.skip || !text.trim() || text.includes(TASK_CLOSEOUT_INSTRUCTION_HEADER)) return text;
    return text + taskCloseoutInstruction;
}
export const workspaceReportInstruction = '\n\n【原任务卡回报】专属工作区符合回收条件后会永久删除。请在本轮最终回复用不超过 900 字的纯文本写明：结果；可取得的仓库和提交（无改动则写基线）；所需输入或生成方法；环境和重跑命令；预期或实测结果。失败时写实际失败结果。输入不可再生或未完成验证时说明限制。关键步骤放在回复最前面，只给必要命令和摘要，避免粘贴完整日志、二进制或密钥。';
export function candidateInstruction(w: Workspace) {
    const candidate = w.execution.candidate;
    if (!candidate) return '';
    if (candidate.kind === 'checkout') return `\n\n只读验收候选为原执行目录 ${w.cwd}，内容摘要 ${candidate.digest}。读取该目录中的候选文件（含未提交和新增文件），核对摘要。候选变化或缺失时报告阻塞。`;
    if (candidate.kind === 'test') return `\n\n本次测试的候选提交为 ${candidate.commit}（tree ${w.candidateTree}）。请在隔离目录 ${w.cwd} 中运行实际测试命令 ${JSON.stringify(candidate.command)}，保留实际结果。`;
    const view = `GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 git --git-dir=${shellQuote(w.repository)}`;
    return `\n\n请只读取绑定的提交 ${candidate.commit}（tree ${w.candidateTree}），使用如下 Git 对象查询。\n`
        + `文件列表：${view} ls-tree -r ${candidate.commit}\n`
        + `差异：${view} ${candidate.baseCommit ? `diff --no-ext-diff --no-textconv ${candidate.baseCommit} ${candidate.commit} --` : `show --no-ext-diff --no-textconv ${candidate.commit} --`}\n`
        + `文件内容：${view} cat-file blob ${candidate.commit}:<路径>（按 shell 规则引用实际路径）。对象不可读时报告阻塞。`;
}

/** Worktrees are reserved for explicit write isolation; ordinary work uses `legacy`. */
export async function prepareWorkspace(queue: TaskQueue, input: { requestID: string; grantID: string; projectID: string; root: string; title?: string; execution?: unknown; options?: unknown }, authorize: () => Promise<void> = async()=>{},
    admit?: (choice: WorkspaceAdmission['choice']) => Promise<WorkspaceAdmission>): Promise<Workspace> {
    const id = hash(`${input.grantID}\n${input.requestID}`);
    let workspace = queue.workspaceById(id);
    if (workspace && workspace.grantID !== input.grantID) workspace = undefined;
    const retiredCode = retiredExecutionError(input.execution);
    if (!workspace && retiredCode) throw new ApiError(retiredCode, 409);
    const execution: Execution = (workspace ? storedExecutionSchema : executionSchema).parse(input.execution ?? {});
    const fingerprint = hash(canonicalBody({ ...input, execution }));
    if (workspace?.retirement) throw new ApiError('WORKSPACE_RETIRED',409);
    if (workspace && workspace.fingerprint !== fingerprint) throw new ApiError('REQUEST_ID_CONFLICT',409);
    const explicitAdmission = execution.closeout && execution.closeout !== 'keep' ? execution.closeout
        : execution.retireAfterIntegration && admit && (!workspace || workspace.createRequestID) ? 'reclaim' as const : undefined;
    const autoAdmission = !explicitAdmission && execution.mode === 'worktree' && !execution.candidate
        && execution.closeout !== 'keep' && admit ? 'reclaim' as const : undefined;
    const needsAdmission = explicitAdmission ?? autoAdmission;
    if (!workspace) {
        if (realpathSync(input.root) !== input.root) throw new ApiError('PROJECT_PATH_CHANGED',403);
        let repository: string = input.root, baseCommit: string | undefined;
        try { repository = realpathSync(resolve(input.root,await gitAsync(input.root,['rev-parse','--git-common-dir']))); }
        catch { if (execution.mode !== 'legacy') throw new ApiError('WORKTREE_REQUIRES_GIT', 400, 'not_sent'); repository = input.root; }
        if (execution.mode === 'worktree') {
            if (realpathSync(await gitAsync(input.root,['rev-parse','--show-toplevel'])) !== input.root) throw new ApiError('WORKTREE_REQUIRES_REPOSITORY_ROOT', 403, 'not_sent');
            baseCommit = await gitAsync(input.root,['rev-parse','--verify','HEAD^{commit}']);
        }
        workspace = queue.transaction((s, cold)=>{
            if (s.tasks.some(t=>t.id===id)||cold?.task(id)||s.cancellations.some(c=>c.grantID===input.grantID&&c.requestID===input.requestID)
                ||cold?.cancellation(input.grantID,input.requestID)) throw new ApiError('REQUEST_ID_CONFLICT',409);
            const prior=s.workspaces.find(w=>w.id===id) ?? cold?.workspace(id);
            if(prior){if(prior.fingerprint!==fingerprint)throw new ApiError('REQUEST_ID_CONFLICT',409);return prior;}
            const usedPorts = new Set(s.workspaces.map(w => w.port));
            let port = 20000 + (s.nextOrder % 40001);
            if (usedPorts.has(port)) {
                port = 20000;
                while (port <= 60000 && usedPorts.has(port)) port++;
            }
            if(port>60000)throw new ApiError('TASK_PORT_RANGE_EXHAUSTED');
            // Ordinary checkout sessions use the Linux system temp directory. Preserve the
            // recorded path for retries and for older Worker/daemon readers.
            const systemTmp = process.platform === 'win32' ? realpathSync(tmpdir()) : '/tmp';
            const temporaryDirectory = execution.mode === 'legacy' ? systemTmp : join(queue.directory, 'temporary', id);
            const cwd = execution.mode === 'worktree' ? join(queue.directory, 'worktrees', id) : input.root;
            const value: Workspace={id,fingerprint,...(execution.mode === 'worktree' ? {createRequestID:input.requestID} : {}),grantID:input.grantID,projectID:input.projectID,root:input.root,repository,
                ...(queue.access.machineID ? { managedBy: { machineID: queue.access.machineID, uid: process.getuid ? process.getuid() : 0 } } : {}),
                ...(execution.mode === 'worktree' && execution.closeout !== 'keep' ? { permanentReclaim: true as const } : {}),
                cwd,branch:execution.mode === 'worktree' ? `dot-task/${id}` : undefined,baseCommit,execution,
                options:input.options as Record<string,unknown>|undefined,temporaryDirectory,port,stage:'preparing',preparationPID:process.pid};
            s.workspaces.push(value);return value;
        });
    }
    const fd=await workspaceLock(queue.directory,id);
    try {
        workspace=queue.workspaceById(id)!;
        // Persist the Owner's work before Git creates a directory. The retry
        // can find the same intent even if the process dies after worktree add.
        if (needsAdmission && !workspace.closeoutHeld && workspace.stage === 'preparing') {
            if (!admit) {
                if (explicitAdmission) throw new ApiError('WORKSPACE_OWNER_OFFLINE', 503);
            } else {
                let evidence: WorkspaceAdmission | undefined;
                try { evidence = await admit(needsAdmission); }
                catch (err) {
                    const code = err instanceof ApiError ? err.code : '';
                    const softAutoFailure = !explicitAdmission && ['WORKSPACE_OWNER_OFFLINE', 'WORKSPACE_MANAGER_UNAVAILABLE',
                        'WORKSPACE_CONTROL_UNAVAILABLE', 'WORKSPACE_REMOTE_UNCONFIRMED', 'WORKSPACE_OWNER_BACKGROUND_UNAVAILABLE',
                        'WORKSPACE_RECLAIM_POLICY_REQUIRED', 'WORKSPACE_PROJECT_NOT_ENROLLED', 'WORKSPACE_GRANT_NOT_ENROLLED'].includes(code);
                    if (!softAutoFailure) throw err;
                }
                if (evidence) {
                    if (evidence.workspaceID !== id || evidence.createRequestID !== input.requestID || evidence.root !== input.root
                        || evidence.grantID !== input.grantID || evidence.projectID !== input.projectID || evidence.machineID !== queue.access.machineID
                        || evidence.choice !== needsAdmission || workspace.admission && canonicalBody(workspace.admission) !== canonicalBody(evidence))
                        throw new ApiError('WORKSPACE_AUTHORIZATION_CHANGED', 403);
                    workspace = queue.transaction(s => {
                        const current = s.workspaces.find(w => w.id === id)!;
                        current.admission = evidence;
                        return current;
                    });
                }
            }
        }
        rememberReclaimCreation(queue.directory, workspace);
        if(workspace.stage==='preparing') {
            const retiredPreparing = retiredExecutionError(workspace.execution);
            if (retiredPreparing) throw new ApiError(retiredPreparing, 409);
            queue.transaction(s=>{s.workspaces.find(w=>w.id===id)!.preparationPID=process.pid;});
            const isolated = Boolean(workspace.branch);
            if(isolated&&!existsSync(workspace.cwd)) {
                privateDirectory(join(queue.directory,'worktrees'),true);
                await authorize();
                const mode = workspace.branch ? ['-b', workspace.branch] : ['--detach'];
                await gitAsync(input.root,['worktree','add',...mode,workspace.cwd,workspace.baseCommit!],fd);
            }
            if (isolated && (execution.closeout || workspace.admission)) {
                if (verifyWorkspace(workspace)?.branch!==workspace.branch) throw new ApiError('WORKTREE_BINDING_CHANGED',409);
                const registered = await gitAsync(input.root,['worktree','list','--porcelain'],fd);
                if (!registered.split('\n\n').some(row => row.startsWith('worktree '+workspace!.cwd+'\n')
                    && row.split('\n').includes('HEAD '+workspace!.baseCommit) && row.split('\n').includes('branch refs/heads/'+workspace!.branch)))
                    throw new ApiError('WORKTREE_BINDING_CHANGED',409);
            }
            const systemTmpCheck = process.platform === 'win32' ? realpathSync(tmpdir()) : '/tmp';
            if (workspace.execution.mode !== 'legacy' || (workspace.temporaryDirectory !== '/tmp' && workspace.temporaryDirectory !== systemTmpCheck))
                privateDirectory(workspace.temporaryDirectory,true);
            // A partially checked out/conflicting directory is retained. Never reset/force it.
            await verifyReviewCandidate(workspace);
            if(isolated && git(workspace.cwd,['status','--porcelain=v1','--untracked-files=all'])) throw new ApiError('WORKTREE_RECOVERY_REQUIRED',409);
            queue.transaction(s=>{const w=s.workspaces.find(w=>w.id===id)!;w.stage='ready';delete w.preparationError;});
        } else if (workspace.testCleanup !== 'removed') verifyWorkspace(workspace);
        const result=queue.workspaceById(id)!;
        rememberWorkspaceIdentity(queue,result);
        return result;
    } catch(e) {
        queue.transaction(s=>{const w=s.workspaces.find(w=>w.id===id)!;w.preparationError=e instanceof ApiError ? e.code : 'WORKTREE_PREPARATION_UNCONFIRMED';});
        if (e instanceof ApiError && ['CANDIDATE_CHANGED', 'CANDIDATE_UNAVAILABLE'].includes(e.code)) queue.releaseCandidate(workspace);
        throw e;
    } finally {releaseWorkspaceLock(fd);}
}
/** The workspace must stay the same checkout of the same repository, started from the
 * recorded baseline. A task may create, rename or switch to any branch of that repository
 * — the assigned `branch` is only the creation name, not a lock — provided the recorded
 * `baseCommit` stays an ancestor of HEAD, so everything it delivers remains reachable from
 * the assigned history. A detached HEAD is rejected: nothing can be fetched or reviewed.
 * The branch the root checkout itself has checked out is also rejected, so a forced
 * `checkout -f -B <rootBranch>` inside the worktree cannot rewrite the user's branch and
 * keep progressing unnoticed. Returns the branch actually checked out.
 */
export function verifyWorkspace(w: Workspace): { branch: string } | null {
    if (w.retirement) throw new ApiError(w.retirement.phase === 'retired' ? 'WORKSPACE_RETIRED' : 'WORKSPACE_RETIRING',409);
    if (realpathSync(w.root) !== w.root || realpathSync(w.cwd) !== w.cwd) throw new ApiError('PROJECT_PATH_CHANGED', 403);
    if (w.execution.mode === 'text') return null;
    if (canonicalRepository(w.root) !== w.repository) throw new ApiError('WORKTREE_BINDING_CHANGED',403);
    const candidate = w.execution.candidate;
    if (candidate && candidate.kind !== 'checkout' && (commitTree(w.root, candidate.commit) !== w.candidateTree
        || candidate.kind === 'commit' && candidate.baseCommit && !commitTree(w.root, candidate.baseCommit))) throw new ApiError('CANDIDATE_CHANGED', 409);
    if (candidate?.kind === 'checkout' && canonicalRepository(w.cwd) !== w.repository) throw new ApiError('CANDIDATE_CHANGED', 409);
    if (candidate?.kind === 'test' && (canonicalRepository(w.cwd) !== w.repository || gitOptional(w.cwd, ['symbolic-ref', '--quiet', 'HEAD']) !== null
        || gitOptional(w.cwd, ['rev-parse', '--verify', 'HEAD']) !== candidate.commit)) throw new ApiError('CANDIDATE_CHANGED', 409);
    if (!w.branch) return null;
    const common = realpathSync(resolve(w.cwd, git(w.cwd, ['rev-parse', '--git-common-dir'])));
    if (common !== w.repository) throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
    const branch = gitOptional(w.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (branch === null || branch === gitOptional(w.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
        || gitOptional(w.cwd, ['merge-base', '--is-ancestor', w.baseCommit!, 'HEAD']) === null)
        throw new ApiError('WORKTREE_BINDING_CHANGED', 403);
    return { branch };
}
export function workspaceResources(w?: Pick<Workspace,'repository'|'root'|'cwd'|'execution'>, sessionID?: string, cooperative = false): Resource[] {
    // Unknown pre-queue execution remains conservative. Known executions count
    // project slots by repository and serialize writes only to the actual checkout.
    const result: Resource[] = [{ key: 'machine', mode: !w ? 'exclusive' : 'shared' }];
    if (w && w.execution.mode !== 'text') {
        // Repository identity counts project slots. Ordinary coordinated writes can overlap;
        // live snapshots, exact handoffs and exclusive operations retain their existing fences.
        result.push({ key: `repo:${hash(w.repository)}`, mode: 'shared' });
        if (w.execution.mode === 'inspect') {
            if (w.execution.source === 'checkout') result.push({ key: `checkout:${hash(w.root)}`, mode: 'shared' });
        } else if (w.execution.candidate?.kind !== 'commit') {
            const checkout=hash(w.cwd);
            const ordinary=cooperative && w.execution.mode==='legacy' && !w.execution.handoff;
            result.push(ordinary ? {key:cooperativeCheckoutResource(checkout),mode:'shared'}
                : {key:`checkout:${checkout}`,mode:w.execution.mode==='read-only'?'shared':'exclusive'});
        }
        result.push(...w.execution.resources.map(key => ({ key: `declared:${key}`, mode: 'exclusive' as const })));
    }
    if (sessionID) result.push({ key: `session:${sessionID}`, mode: 'exclusive' });
    return result;
}

/** @deprecated A boolean process callback is not disposition or retirement authority. */
export function cleanCompletedWorkspace(_queue: TaskQueue, _id: string, _processStopped: () => boolean = () => false): never {
    throw new ApiError('WORKTREE_LIFECYCLE_POLICY_REQUIRED',403);
}

/** The assigned branch is the creation name, not necessarily the checked-out one. Report
 * both so a reviewer is not sent to a branch the task already moved away from.
 */
export function workspaceBranch(w: Workspace) {
    return w.branch ? gitOptional(w.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) : null;
}

export async function workspaceResult(w: Workspace) {
    verifyWorkspace(w);
    if (restrictedExecution(w.execution.mode) || w.repository === w.root || w.execution.candidate?.kind === 'commit') return {};
    const resultCommit = git(w.cwd, ['rev-parse', '--verify', 'HEAD^{commit}']);
    // A large status listing must not prevent a finished turn from releasing its slot.
    // Drain stdout without buffering paths, and still require Git to exit successfully.
    let worktreeDirty = false;
    await workspaceGit(w.cwd, ['status', '--porcelain=v1', '--untracked-files=normal'], undefined, undefined, undefined,
        { onStdout: () => { worktreeDirty = true; } });
    return { resultCommit, worktreeDirty };
}
