import { relayTransportUrl } from '@/relay/localTransport';
import axios from 'axios';
import { isRetiredAgySession } from '@/agyStream/engine';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeBase64, decrypt } from '@/api/encryption';
import { FileEventMessageSchema, UserMessageSchema, type Metadata } from '@/api/types';
import type { SessionEncryptionData } from './types';
import type { PersistedSession } from '@/persistence';
import {
    currentProcessOwnerUid,
    isWin32HostOrTest,
    readHostProcess,
    readLinuxProcess,
    sameHostPath,
    type Win32LaunchBindingsStore,
} from 'happy-agent/automation';
import { isOrdinarySleepSession, sleepGenerationPattern } from './sessionSleepPolicy';

type SleepState = {
  metadata: string;
  metadataVersion: number;
  agentStateVersion: number;
  archiveVersion: number;
  seq: number;
};

type SleepMessagePage = {
  sleepState?: SleepState;
  messages?: Array<{ seq: number; content: { t: string; c: string } }>;
  hasMore?: boolean;
};

export function sameSessionKey(expected: Uint8Array, received: Uint8Array): boolean {
  return expected.length === received.length && timingSafeEqual(expected, received);
}

const PREVIOUS_TASK_SLEEP_FLAVORS = new Set(['codex', 'claude', 'agy', 'codebuddy']);

/** A task marker scopes the lookup. Only the worker's saved identity can corroborate it. */
export function readPreviousCodexTaskProcess(
    pid: number,
    cwd: string,
    flavor: Metadata['flavor'] = 'codex',
    win32Bindings?: Win32LaunchBindingsStore,
) {
    if (!flavor || !PREVIOUS_TASK_SLEEP_FLAVORS.has(flavor)) return;
    if (isWin32HostOrTest()) {
        if (!win32Bindings) return;
        const identity = readHostProcess(pid, cwd);
        if (!identity || identity.uid !== currentProcessOwnerUid() || identity.processGroup !== pid || !sameHostPath(identity.cwd, cwd)) return;
        const binding = win32Bindings.read(pid, identity.startTicks);
        if (!binding || !binding.workspaceID || !/^[a-f0-9]{64}$/.test(binding.workspaceID)
            || binding.bootID !== identity.bootID || binding.cgroup !== identity.cgroup
            || !sameHostPath(binding.cwd, cwd) || binding.flavor !== flavor || binding.taskSleep !== true
            || (flavor !== 'codex' && binding.restricted === true)
            || !isDeepStrictEqual(readHostProcess(pid, cwd), identity)) return;
        return { workspaceID: binding.workspaceID, identity };
    }
    const identity = readLinuxProcess(pid);
    if (!identity || identity.uid !== process.getuid?.() || identity.processGroup !== pid || identity.cwd !== cwd) return;
    try {
        const env = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
        const task = env.filter(line => line.startsWith('HAPPY_TASK_ID='));
        const sleepKey = flavor === 'codex' ? 'HAPPY_CODEX_TASK_SLEEP' : 'HAPPY_TASK_IDLE_SLEEP';
        const sleep = env.filter(line => line.startsWith(`${sleepKey}=`));
        const restricted = flavor !== 'codex' && env.some(line => line.startsWith('HAPPY_TASK_RESTRICTION='));
        const workspaceID = task[0]?.slice('HAPPY_TASK_ID='.length);
        if (task.length !== 1 || !workspaceID || !/^[a-f0-9]{64}$/.test(workspaceID)
            || sleep.length !== 1 || sleep[0] !== `${sleepKey}=1`
            || restricted
            || !isDeepStrictEqual(readLinuxProcess(pid), identity)) return;
        return { workspaceID, identity };
    } catch {
        return;
    }
}

export function nativeSleepSessionId(metadata: Metadata): string | undefined {
    switch (metadata.flavor) {
        case 'codex': return metadata.codexThreadId;
        case 'claude': return metadata.claudeSessionId;
        case 'agy': return isRetiredAgySession(metadata) ? undefined : metadata.agyAcpSessionId;
        case 'codebuddy': return metadata.codebuddySessionId;
        default: return undefined;
    }
}

/** The PID and inherited marker must match the launch that this daemon recorded. */
export function readOrdinarySleepProcess(
    pid: number,
    cwd: string,
    generation: string | undefined,
    win32Bindings?: Win32LaunchBindingsStore,
) {
    if (!generation || !sleepGenerationPattern.test(generation)) return;
    if (isWin32HostOrTest()) {
        if (!win32Bindings) return;
        const identity = readHostProcess(pid, cwd);
        if (!identity || identity.uid !== currentProcessOwnerUid() || identity.processGroup !== pid || !sameHostPath(identity.cwd, cwd)) return;
        const binding = win32Bindings.read(pid, identity.startTicks);
        if (!binding || binding.sleepGeneration !== generation
            || binding.bootID !== identity.bootID || binding.cgroup !== identity.cgroup
            || !sameHostPath(binding.cwd, cwd)
            || !isDeepStrictEqual(readHostProcess(pid, cwd), identity)) return;
        return identity;
    }
    try {
        const identity = readLinuxProcess(pid);
        if (!identity || identity.uid !== process.getuid?.() || identity.processGroup !== pid || identity.cwd !== cwd) return;
        const marker = `HAPPY_SESSION_SLEEP_GENERATION=${generation}`;
        if (!readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(marker)
            || !isDeepStrictEqual(readLinuxProcess(pid), identity)) return;
        return identity;
    } catch {
        return;
    }
}

export function sessionSleepOwner(metadata: Metadata | undefined, machineId: string, pid: number, workspaceID?: string): metadata is Metadata {
  return !!metadata && PREVIOUS_TASK_SLEEP_FLAVORS.has(metadata.flavor ?? '')
    && metadata.hostPid === pid && metadata.machineId === machineId
    && metadata.startedBy === 'daemon' && metadata.startedFromDaemon === true
    && typeof metadata.path === 'string' && isAbsolute(metadata.path)
        && (workspaceID ? !metadata.happyTask || metadata.happyTask.taskId === workspaceID
            : isOrdinarySleepSession(metadata))
        && !metadata.isSideChat
    && !metadata.parentSessionId && !metadata.forkedFromMessageId
        && !('bot' in metadata && metadata.bot);
}

export function matchesSleepOwner(
    candidate: Metadata, expected: Metadata, machineId: string, pid: number, threadId: string, workspaceID?: string,
): boolean {
    return sessionSleepOwner(candidate, machineId, pid, workspaceID) && candidate.flavor === expected.flavor
        && (expected.flavor !== 'agy' || !isRetiredAgySession(expected))
        && nativeSleepSessionId(candidate) === threadId && sameHostPath(resolve(candidate.path), resolve(expected.path))
        && candidate.happyTaskRestriction === expected.happyTaskRestriction
        && candidate.happyTask?.taskId === expected.happyTask?.taskId
        && candidate.happyTask?.origin.path === expected.happyTask?.origin.path
        && (!workspaceID || isDeepStrictEqual(candidate.sandbox, expected.sandbox));
}

/** A stopped PID can also describe a failed wake. Only an idle handoff
 * confirmed ready by the daemon can give up its execution resources. */
export function readyTaskSleep(
    session: Pick<PersistedSession, 'codexSleep' | 'metadata' | 'seq'>, current: Metadata, machineId: string, relayUrl: string,
) {
    const sleep = session.codexSleep;
    if (!sleep?.task || sleep.trigger !== 'idle' || sleep.phase !== 'ready' || sleep.relayUrl !== relayUrl
        || sleep.dispatchStartedAt !== undefined || sleep.dispatchPid !== undefined || sleep.dispatchGeneration !== undefined
        || !validSeq(sleep.afterSeq) || !sleep.afterSeq || !validSeq(session.seq) || session.seq <= sleep.afterSeq
        || session.metadata.hostPid !== sleep.ownerPid || session.metadata.machineId !== machineId
        || nativeSleepSessionId(session.metadata) !== sleep.threadId
        || session.metadata.lifecycleState !== 'sleeping' || current?.lifecycleState !== 'sleeping'
        || !matchesSleepOwner(current, session.metadata, machineId, sleep.ownerPid, sleep.threadId, sleep.task.workspaceID)) return;
    return { ...sleep.task, ownerPid: sleep.ownerPid, afterSeq: sleep.afterSeq, throughSeq: session.seq };
}

function validSeq(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Read only the known session and one ordered page beyond the supplied cursor. */
export async function readCodexSleepPage(
  relayUrl: string, token: string, id: string, afterSeq: number, limit: number, encryption: SessionEncryptionData,
) {
  const response = await axios.get<SleepMessagePage>(
    `${relayTransportUrl(relayUrl, token)}/v3/sessions/${encodeURIComponent(id)}/messages`, {
      headers: { Authorization: `Bearer ${token}` },
      params: { after_seq: afterSeq, limit, include_sleep_state: true },
      timeout: 5_000,
      validateStatus: status => status === 200 || status === 404,
    },
  );
  if (response.status === 404) return { kind: 'deleted' as const };
  const { sleepState, messages, hasMore } = response.data;
  if (!sleepState || typeof sleepState.metadata !== 'string' || !validSeq(sleepState.archiveVersion)
    || !validSeq(sleepState.seq) || !validSeq(sleepState.agentStateVersion) || !validSeq(sleepState.metadataVersion)
    || !Array.isArray(messages) || typeof hasMore !== 'boolean') return { kind: 'unavailable' as const };

  const { encryptionKey, encryptionVariant } = encryption;
  const metadata = decrypt(encryptionKey, encryptionVariant, decodeBase64(sleepState.metadata)) as Metadata | null;
  if (!metadata) return { kind: 'unavailable' as const };
  let scanSeq = afterSeq;
  let startupOnly = afterSeq === 0;
  let sleepCommand = false;
  let onlyOutputs = true;
  let blocked = messages.length === 0 && hasMore
    || !hasMore && (messages.at(-1)?.seq ?? afterSeq) < sleepState.seq;
  for (const item of messages) {
    // A gap may be a late commit. Keep the last proven cursor so the next
    // poll checks again without skipping a message or an attachment.
    if (!validSeq(item.seq) || item.seq !== scanSeq + 1 || item.content?.t !== 'encrypted' || typeof item.content?.c !== 'string') {
      blocked = true;
      break;
    }
    const body = decrypt(encryptionKey, encryptionVariant, decodeBase64(item.content.c));
    if (!body) {
      blocked = true;
      break;
    }
    scanSeq = item.seq;
    if (startupOnly) {
      const event = body as { role?: string; content?: { type?: string; data?: { type?: string } } };
      startupOnly = event.role === 'agent' && event.content?.type === 'event' && event.content.data?.type === 'ready';
    }
    const role = (body as { role?: string }).role;
    // Output pages can contain hundreds of rows. Both schemas require a specific role.
    if (role === 'agent') continue;
    if (role !== 'session' || FileEventMessageSchema.safeParse(body).success) onlyOutputs = false;
    if (role !== 'user') continue;
    const user = UserMessageSchema.safeParse(body);
    if (user.success) {
      // The control row can close an idle turn, but repeated /sleep on a
      // parked session is itself not work that should start a native model.
      if (user.data.content.text.trim() !== '/sleep') {
        const manualUserInput = user.data.meta?.sentFrom !== 'happy-automation';
        return { kind: 'page' as const, sleepState, metadata, hasUserInput: true, manualUserInput, scanSeq, sleepCommand, blocked, onlyOutputs: false, hasMore };
      }
      sleepCommand = true;
    }
  }
  return { kind: 'page' as const, sleepState, metadata, hasUserInput: false, manualUserInput: false, scanSeq, sleepCommand, blocked, onlyOutputs, hasMore,
    startupOnly: startupOnly && !blocked && !hasMore && scanSeq === sleepState.seq };
}
