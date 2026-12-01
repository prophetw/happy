import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workspaceGit } from './taskWorkspaces';
import { ApiError } from './schema';
import { objectID } from './execution';
import type { RemoteRefEvidence, RemoteRefQuery } from './remoteRefSchema';

const observedRef = 'refs/happy/remote-observation';
type TreeEvidence = Pick<Extract<RemoteRefEvidence, { state: 'resolved' }>, 'tree' | 'entry' | 'reachable'>;

export async function readRemoteRef(root: string, pin: string, query: RemoteRefQuery, deadline: number,
    now = Date.now, git = workspaceGit): Promise<RemoteRefEvidence> {
    const { remote, ref, path, ancestor } = query;
    const remaining = () => Math.max(1, deadline - now() - 1500);
    const report = <T extends { state: RemoteRefEvidence['state'] }>(data: T) =>
        ({ ...query, checkedAt: new Date(now()).toISOString(), ...data });
    // Read the effective mapping without running a transport in the project checkout.
    const checkPin = async () => {
        try {
            const [directory, format] = (await git(root, ['rev-parse', '--show-toplevel', '--show-object-format'], undefined, remaining())).split('\n');
            if (directory === root && (format === 'sha1' || format === 'sha256')
                && await git(root, ['remote', 'get-url', '--all', '--', remote], undefined, remaining()) === pin) return format;
        } catch { /* An unreadable or changed mapping cannot authorize the transport. */ }
        throw new ApiError('REMOTE_REF_NOT_AUTHORIZED', 403);
    };
    const localFormat = await checkPin();
    const scratch = await mkdtemp(join(tmpdir(), 'happy-remote-ref-'));
    try {
        const protocol = pin.startsWith('/') ? 'file' : pin.startsWith('https://') ? 'https' : 'ssh';
        let repository = scratch;
        const run = (args: string[], timeout = remaining(), input?: string) => git(repository, ['-c', 'protocol.allow=never',
            '-c', `protocol.${protocol}.allow=always`, '-c', 'http.followRedirects=false', '-c', 'core.sshCommand=ssh -o BatchMode=yes',
            ...args], undefined, timeout, undefined,
            { isolatedConfig: true, input });
        const resolveTip = async (): Promise<string | null | undefined> => {
            try {
                const rows = await run(['ls-remote', '--refs', '--', pin, ref]);
                const matches = rows.split('\n').map(row => row.split('\t')).filter(([, name]) => name === ref);
                if (matches.length === 0) return null;
                const [tip, , extra] = matches[0];
                if (matches.length === 1 && extra === undefined && objectID.safeParse(tip).success) return tip;
            } catch { /* A failed query is distinct from an empty advertisement. */ }
            return undefined;
        };
        const fetchTip = async () => {
            try {
                await run(['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', '--no-recurse-submodules',
                    '--filter=blob:none', ...(ancestor === undefined ? ['--depth=1'] : []), '--', pin, `${ref}:${observedRef}`],
                    Math.max(1, Math.floor(remaining() * 0.75)));
                return objectID.parse(await run(['rev-parse', '--verify', observedRef]));
            } catch { return undefined; }
        };
        if (protocol === 'file' && await realpath(pin).catch(() => undefined) !== pin) return report({ state: 'remote_unavailable' });
        await run(['init', '--bare', '--template=', `--object-format=${localFormat}`]);
        const needObjects = path !== undefined || ancestor !== undefined;
        // An exact fetch gives the advertised branch tip and its objects in one connection.
        let tip = needObjects ? await fetchTip() : undefined;
        if (!tip) {
            await checkPin();
            const advertised = await resolveTip();
            if (advertised === undefined) return report({ state: 'remote_unavailable' });
            if (advertised === null) return report({ state: 'ref_not_found' });
            if (!needObjects) return report({ state: 'resolved', tip: advertised });
            const remoteFormat = advertised.length === 40 ? 'sha1' : 'sha256';
            if (remoteFormat === localFormat) return report({ state: 'object_unavailable', tip: advertised });
            repository = join(scratch, remoteFormat);
            await mkdir(repository);
            await run(['init', '--bare', '--template=', `--object-format=${remoteFormat}`]);
            tip = await fetchTip();
            if (!tip) return report({ state: 'object_unavailable', tip: advertised });
            if (tip !== advertised) return report({ state: 'ref_moved', tip: advertised, currentTip: tip });
        }

        let evidence: TreeEvidence | undefined;
        try {
            if (await run(['cat-file', '-t', tip]) !== 'commit') throw new Error('expected commit');
            const tree = objectID.parse(await run(['rev-parse', '--verify', `${tip}^{tree}`]));
            if (await run(['cat-file', '-t', tree]) !== 'tree') throw new Error('expected tree');
            let entry: TreeEvidence['entry'];
            if (path !== undefined) {
                const row = await run(['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', tree, '--', path]);
                const match = /^([0-7]{6}) (blob|tree|commit) ([a-f0-9]+)\t([^\0]+)\0$/.exec(row);
                if (row && (!match || match[4] !== path)) throw new Error('unexpected tree entry');
                entry = match ? { mode: match[1], type: match[2] as 'blob' | 'tree' | 'commit', object: objectID.parse(match[3]) } : null;
            }
            let reachable: boolean | undefined;
            if (ancestor !== undefined) {
                if (ancestor.length !== tip.length || await run(['rev-parse', '--is-shallow-repository']) !== 'false') throw new Error('incomplete ancestry');
                // Verify the complete commit graph before using missing commit objects as negative evidence.
                await run(['rev-list', '--quiet', tip]);
                const candidate = await run(['cat-file', '--batch-check=%(objecttype)'], remaining(), ancestor + '\n');
                if (candidate !== 'commit' && candidate !== ancestor + ' missing') throw new Error('expected ancestor commit');
                reachable = candidate === 'commit' && await run(['for-each-ref', `--contains=${ancestor}`, '--format=%(objectname)', observedRef]) === tip;
            }
            evidence = { tree, ...(path !== undefined ? { entry } : {}), ...(ancestor !== undefined ? { reachable } : {}) };
        } catch { /* Recheck the live ref to distinguish a moving target from unreadable objects. */ }

        await checkPin();
        const currentTip = await resolveTip();
        if (currentTip === undefined) return report({ state: 'remote_unavailable', tip });
        if (currentTip !== tip) return report({ state: 'ref_moved', tip, currentTip });
        return evidence ? report({ state: 'resolved', tip, ...evidence }) : report({ state: 'object_unavailable', tip });
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}
