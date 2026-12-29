import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ApiError } from './schema';
import { workspaceGit } from './taskWorkspaces';
import { integrationProof } from './workspaceDeliveryEvidence';
import { githubDelivery, type githubDeliveryPolicySchema } from './workspaceGithubDelivery';
import type { z } from 'zod';

type Policy = { root: string; remote?: string; mainRef: string; reclaimRemoteURL?: string; allowHttpWithLocalMain?: boolean; delivery?: {
    remoteURL: string; github?: z.infer<typeof githubDeliveryPolicySchema>;
} };
export type ReclaimTarget = { commit: string; remoteURL: string; head: string; proof: 'ancestor' | 'exact-content' | 'patch-equivalent' | 'pull-request' };

export async function reclaimRemotePin(policy: Policy): Promise<string> {
    const pin = policy.reclaimRemoteURL ?? policy.delivery?.remoteURL;
    if (!policy.remote || !pin) throw new ApiError('WORKSPACE_REMOTE_UNCONFIRMED', 409);
    const configured = await workspaceGit(policy.root, ['remote', 'get-url', '--all', policy.remote]);
    // Reject rewritten or ambiguous transport and query the already pinned URL.
    if (pin !== configured || /[\x00-\x20]/.test(pin) || pin.includes('::')
        || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(pin) && !/^(?:https|ssh|git|file):\/\//.test(pin)
            && !(policy.allowHttpWithLocalMain && pin.startsWith('http://'))
        || /^https?:\/\/[^/]*@/.test(pin))
        throw new ApiError('WORKSPACE_REMOTE_UNCONFIRMED', 409);
    return pin;
}

// Use the same SSH endpoint as dot-publish when port 22 is unavailable.
async function remoteGit(root:string,url:string,args:string[],timeout:number) {
    try { return await workspaceGit(root,args,undefined,timeout); }
    catch (cause) {
        if (!/^git@github\.com:[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(url)) throw cause;
        return workspaceGit(root,['-c','core.sshCommand=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o HostKeyAlias=github.com -o HostName=ssh.github.com -p 443',...args],undefined,timeout);
    }
}

export async function readReclaimTarget(policy: Policy): Promise<{ commit: string; remoteURL: string }> {
    const pin = await reclaimRemotePin(policy);
    try {
        const http = pin.startsWith('http://');
        // For an explicitly enabled HTTP origin, the live advertisement must match both
        // independently retained refs in the original checkout. Never follow HTTP redirects.
        const localTips = http ? await workspaceGit(policy.root, ['rev-parse', policy.mainRef + '^{commit}',
            'refs/remotes/' + policy.remote + '/' + policy.mainRef.slice('refs/heads/'.length) + '^{commit}']) : undefined;
        // Give the pinned SSH host time to finish a cold connection. The
        // Owner still bounds a probe and retains the checkout on timeout.
        const result = await remoteGit(policy.root, pin, [...(http ? ['-c','http.followRedirects=false'] : []),
            'ls-remote','--refs','--',pin,policy.mainRef],12_000);
        const [commit,ref] = result.split('\t');
        if (/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit) && ref === policy.mainRef
            && (localTips === undefined || localTips === commit + '\n' + commit))
            return { commit, remoteURL:pin };
    } catch { /* An offline remote cannot prove integration. */ }
    throw new ApiError('WORKSPACE_REMOTE_UNCONFIRMED', 409);
}

/** Read missing objects in a disposable bare repository, leaving even FETCH_HEAD in the project untouched. */
export async function withTargetObjects<T>(policy:Pick<Policy,'root'|'mainRef'>, repository:string, scratchRoot:string,
    target:{commit:string;remoteURL:string}, compare:(directory:string)=>Promise<T>):Promise<T> {
    let scratch: string | undefined;
    try {
        let proofRoot = policy.root;
        try { await workspaceGit(proofRoot, ['cat-file', '-e', target.commit + '^{commit}']); }
        catch {
            if (target.remoteURL.startsWith('http://')) throw new ApiError('WORKSPACE_REMOTE_UNCONFIRMED', 409);
            scratch = await mkdtemp(join(scratchRoot, 'git-proof-'));
            const format = await workspaceGit(policy.root, ['rev-parse', '--show-object-format']);
            await workspaceGit(scratch, ['init', '--bare', '--object-format=' + format]);
            await writeFile(join(scratch, 'objects', 'info', 'alternates'), join(repository, 'objects') + '\n', { mode: 0o600 });
            const transport = target.remoteURL.includes(':') ? target.remoteURL : resolve(policy.root,target.remoteURL);
            await remoteGit(scratch, transport, ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--',
                transport, policy.mainRef], 25_000);
            await workspaceGit(scratch, ['cat-file', '-e', target.commit + '^{commit}']);
            proofRoot = scratch;
        }
        return await compare(proofRoot);
    } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
    }
}

export async function proveReclaimTarget(policy: Policy, repository: string, scratchRoot: string,
    candidate: { head: string; base: string; branch: string }, allowPatchEquivalent = false): Promise<ReclaimTarget> {
    const target = await readReclaimTarget(policy);
    const proof = await withTargetObjects(policy,repository,scratchRoot,target,async proofRoot=>{
        const result = await integrationProof(proofRoot,candidate.head,target.commit,candidate.base);
        if (result==='ancestor' || result==='exact-content') return result;
        if (allowPatchEquivalent && candidate.head !== candidate.base) {
            // Rebased or cherry-picked linear commits whose patch-ids are all present on main.
            try {
                await workspaceGit(proofRoot, ['merge-base', '--is-ancestor', candidate.base, target.commit]);
                if (!await workspaceGit(proofRoot, ['rev-list', '--merges', `${target.commit}..${candidate.head}`])) {
                    const cherry = await workspaceGit(proofRoot, ['cherry', target.commit, candidate.head, candidate.base]);
                    const count = Number(await workspaceGit(proofRoot, ['rev-list', '--count', `${target.commit}..${candidate.head}`]));
                    if (count > 0 && cherry && cherry.split('\n').length === count && cherry.split('\n').every(line => line.startsWith('- ')))
                        return 'patch-equivalent' as const;
                }
            } catch { /* Fall through to other proofs. */ }
        }
        if (candidate.head === candidate.base) {
            // An unchanged checkout may have started at a commit that was later
            // cherry-picked. The single parent must already be on main, and the
            // complete original delta must still be present on the live target.
            const [, parent, ...otherParents] = (await workspaceGit(proofRoot,
                ['rev-list','--parents','-n','1',candidate.head])).split(' ');
            if (parent && !otherParents.length && await integrationProof(proofRoot,candidate.head,target.commit,parent)==='exact-content')
                return 'exact-content' as const;
        }
        if (!policy.delivery?.github) return;
        const pr=await githubDelivery(policy.delivery.github,candidate.branch,policy.mainRef.slice('refs/heads/'.length),candidate.head).read();
        if (pr?.state==='MERGED' && pr.mergeCommit?.oid && await integrationProof(proofRoot,pr.mergeCommit.oid,target.commit)==='ancestor')
            return 'pull-request' as const;
        return undefined;
    });
    const current = await readReclaimTarget(policy);
    if (target.commit !== current.commit || target.remoteURL !== current.remoteURL)
        throw new ApiError('WORKSPACE_REMOTE_UNCONFIRMED', 409);
    if (!proof) throw new ApiError('WORKSPACE_NOT_IN_MAIN', 409);
    return { ...target, head: candidate.head, proof };
}
