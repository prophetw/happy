import type { GitStatus, Metadata } from '@/sync/storageTypes';
import { getRepoPath, isHappyControlWorktreePath, isWorktreePath } from '@/utils/worktreePaths';
import { resolveStatusBarGitBranch } from '@/utils/sessionStatusBar';

export type SessionHeaderTitlePartKind = 'machine' | 'project' | 'branch';

export interface SessionHeaderTitlePart {
    kind: SessionHeaderTitlePartKind;
    value: string;
}

export interface SessionHeaderTitle {
    machineName: string | null;
    projectName: string | null;
    branchName: string | null;
    parts: SessionHeaderTitlePart[];
    text: string;
}

export interface SessionHeaderMachineLike {
    id: string;
    metadata?: {
        displayName?: string | null;
        host?: string | null;
    } | null;
}

export interface ResolveSessionHeaderTitleInput {
    metadata: Metadata | null | undefined;
    machine?: SessionHeaderMachineLike | null;
    gitStatus?: Pick<GitStatus, 'branch'> | null;
    fallbackProjectName?: string | null;
}

export interface SessionHeaderSegmentStyle {
    flexShrink: number;
    maxWidth?: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_PATTERN = /^[0-9a-f]{32,}$/i;
const HAPPY_CONTROL_TEMPORARY_PATH_PATTERN = /(?:^|\/)\.local\/state\/happy-control\/machines\/[0-9a-f]{64}\/temporary\/[0-9a-f]{64}(?:\/|$)/i;
const TEMP_OR_WORKTREE_DIR_PATTERN = /(?:^|[\\/])(?:worktrees?|temporary|tmp)(?:[\\/]|$)/i;
const GENERIC_WORKTREES_MARKER = '/.worktrees/';
const NON_BRANCH_PLACEHOLDERS = new Set(['(detached)', '(initial)']);

function isOpaqueIdentifier(value: string): boolean {
    return UUID_PATTERN.test(value) || LONG_HEX_PATTERN.test(value);
}

function isHappyControlTemporaryPath(portablePath: string): boolean {
    return HAPPY_CONTROL_TEMPORARY_PATH_PATTERN.test(portablePath);
}

function stripKnownWorktreeSuffix(rawPath: string): string {
    const portable = rawPath.replace(/\\/g, '/');
    if (isWorktreePath(portable)) {
        return rawPath.slice(0, getRepoPath(portable).length);
    }
    const genericIndex = portable.indexOf(GENERIC_WORKTREES_MARKER);
    if (genericIndex !== -1) {
        return rawPath.slice(0, genericIndex);
    }
    return rawPath;
}

function extractProjectDirName(rawPath: string | null | undefined, homeDir?: string | null): string | null {
    const trimmed = rawPath?.trim();
    if (!trimmed) return null;
    const normalized = trimmed.replace(/[\\/]+$/, '');
    if (!normalized) return null;

    const normalizedHome = homeDir?.trim().replace(/[\\/]+$/, '');
    if (normalized === '~' || (normalizedHome && normalized === normalizedHome)) {
        return 'Home';
    }

    const segment = normalized.split(/[\\/]/).filter(Boolean).at(-1)?.trim() ?? '';
    if (!segment) return null;
    if (isOpaqueIdentifier(segment) && TEMP_OR_WORKTREE_DIR_PATTERN.test(normalized)) {
        return null;
    }
    return segment;
}

function sanitizeProjectCandidate(candidate: string | null | undefined, homeDir?: string | null): string | null {
    const trimmed = candidate?.trim();
    if (!trimmed) return null;
    const resolved = /[\\/]/.test(trimmed)
        ? extractProjectDirName(stripKnownWorktreeSuffix(trimmed), homeDir)
        : trimmed;
    if (!resolved || isOpaqueIdentifier(resolved)) return null;
    return resolved;
}

export function resolveHeaderMachineName(
    metadata: Metadata | null | undefined,
    machine?: SessionHeaderMachineLike | null,
): string | null {
    const rawIds = new Set(
        [machine?.id, metadata?.machineId]
            .map((value) => value?.trim())
            .filter((value): value is string => Boolean(value)),
    );
    const candidates = [
        machine?.metadata?.displayName,
        machine?.metadata?.host,
        metadata?.host,
    ];
    for (const candidate of candidates) {
        const trimmed = candidate?.trim();
        if (!trimmed) continue;
        if (rawIds.has(trimmed)) continue;
        if (isOpaqueIdentifier(trimmed)) continue;
        return trimmed;
    }
    return null;
}

export function resolveHeaderProjectName(
    metadata: Metadata | null | undefined,
    fallbackProjectName?: string | null,
): string | null {
    const taskOrigin = metadata?.happyTask?.origin?.path?.trim();
    if (taskOrigin) {
        const fromOrigin = extractProjectDirName(stripKnownWorktreeSuffix(taskOrigin), metadata?.homeDir);
        if (fromOrigin) return fromOrigin;
    }

    if (metadata?.workspace && metadata?.project?.name) {
        const fromRigProject = sanitizeProjectCandidate(metadata.project.name, metadata.homeDir);
        if (fromRigProject) return fromRigProject;
    }

    const rawPath = metadata?.path?.trim();
    if (rawPath) {
        const portable = rawPath.replace(/\\/g, '/');
        if (!isHappyControlWorktreePath(portable) && !isHappyControlTemporaryPath(portable)) {
            const fromPath = extractProjectDirName(stripKnownWorktreeSuffix(rawPath), metadata?.homeDir);
            if (fromPath) return fromPath;
        }
    }

    const fromProject = sanitizeProjectCandidate(metadata?.project?.name, metadata?.homeDir);
    if (fromProject) return fromProject;

    return sanitizeProjectCandidate(fallbackProjectName, metadata?.homeDir);
}

export function resolveHeaderBranchName(
    metadata: Metadata | null | undefined,
    gitStatus?: Pick<GitStatus, 'branch'> | null,
): string | null {
    const metadataBranch = typeof metadata?.gitBranch === 'string' ? metadata.gitBranch : null;
    const resolved = resolveStatusBarGitBranch(gitStatus?.branch, metadataBranch);
    if (!resolved || NON_BRANCH_PLACEHOLDERS.has(resolved)) {
        return null;
    }
    return resolved;
}

/**
 * Resolves the execution session header title in the order:
 * machine display name · project directory last segment · current Git branch.
 *
 * Missing parts are omitted rather than fabricated, and opaque IDs, full paths,
 * or temporary workspace directory hashes are never surfaced.
 */
export function resolveSessionHeaderTitle({
    metadata,
    machine = null,
    gitStatus = null,
    fallbackProjectName = null,
}: ResolveSessionHeaderTitleInput): SessionHeaderTitle {
    const machineName = resolveHeaderMachineName(metadata, machine);
    const projectName = resolveHeaderProjectName(metadata, fallbackProjectName);
    const branchName = resolveHeaderBranchName(metadata, gitStatus);

    const parts: SessionHeaderTitlePart[] = [];
    if (machineName) parts.push({ kind: 'machine', value: machineName });
    if (projectName) parts.push({ kind: 'project', value: projectName });
    if (branchName) parts.push({ kind: 'branch', value: branchName });

    return {
        machineName,
        projectName,
        branchName,
        parts,
        text: parts.map((part) => part.value).join(' · '),
    };
}

/**
 * Computes per-segment truncation budgets so the project directory name keeps
 * top visibility priority on narrow screens and cannot be squeezed out by a
 * long machine name or long Git branch name.
 */
export function resolveSessionHeaderSegmentLayout(
    parts: readonly SessionHeaderTitlePart[],
    availableWidth: number,
): Record<SessionHeaderTitlePartKind, SessionHeaderSegmentStyle> {
    const hasProject = parts.some((part) => part.kind === 'project');

    if (parts.length <= 1) {
        const single: SessionHeaderSegmentStyle = availableWidth > 0
            ? { flexShrink: 1, maxWidth: Math.floor(availableWidth) }
            : { flexShrink: 1 };
        return { machine: single, project: single, branch: single };
    }

    if (availableWidth <= 0) {
        return {
            machine: { flexShrink: 1 },
            project: { flexShrink: hasProject ? 0 : 1 },
            branch: { flexShrink: 1 },
        };
    }

    const separatorBudget = (parts.length - 1) * 14;
    const usable = Math.max(60, availableWidth - separatorBudget);

    if (parts.length === 3) {
        const narrow = availableWidth < 420;
        return {
            machine: { flexShrink: 1, maxWidth: Math.floor(usable * (narrow ? 0.36 : 0.40)) },
            project: { flexShrink: 0, maxWidth: Math.floor(usable * 0.56) },
            branch: { flexShrink: 1, maxWidth: Math.floor(usable * (narrow ? 0.36 : 0.45)) },
        };
    }

    if (hasProject) {
        const sibling: SessionHeaderSegmentStyle = { flexShrink: 1, maxWidth: Math.floor(usable * 0.46) };
        return {
            machine: sibling,
            project: { flexShrink: 0, maxWidth: Math.floor(usable * 0.64) },
            branch: sibling,
        };
    }

    const pair: SessionHeaderSegmentStyle = { flexShrink: 1, maxWidth: Math.floor(usable * 0.55) };
    return { machine: pair, project: pair, branch: pair };
}
