import axios from 'axios';
import { timingSafeEqual } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { decodeBase64, decrypt } from '@/api/encryption';
import { sessionAttentionVisibility } from '@/api/sessionAttention';
import { UserMessageSchema, type Metadata } from '@/api/types';
import type { SessionEncryptionData } from './types';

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

export function ordinaryCodexOwner(metadata: Metadata | undefined, machineId: string, pid: number): metadata is Metadata {
  return !!metadata && metadata.flavor === 'codex' && metadata.hostPid === pid && metadata.machineId === machineId
    && metadata.startedBy === 'daemon' && metadata.startedFromDaemon === true
    && typeof metadata.path === 'string' && isAbsolute(metadata.path)
    && !metadata.happyTask && !metadata.happyTaskRestriction && !metadata.isSideChat
    && !metadata.parentSessionId && !metadata.forkedFromMessageId
    && sessionAttentionVisibility(metadata) === 'normal' && !('bot' in metadata && metadata.bot);
}

export function matchesCodexOwner(
  candidate: Metadata, expected: Metadata, machineId: string, pid: number, threadId: string,
): boolean {
  return ordinaryCodexOwner(candidate, machineId, pid)
    && candidate.codexThreadId === threadId && resolve(candidate.path) === resolve(expected.path);
}

function validSeq(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Read only the known session and one ordered page beyond the supplied cursor. */
export async function readCodexSleepPage(
  relayUrl: string, token: string, id: string, afterSeq: number, limit: number, encryption: SessionEncryptionData,
) {
  const response = await axios.get<SleepMessagePage>(
    `${relayUrl}/v3/sessions/${encodeURIComponent(id)}/messages`, {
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
  let sleepCommand = false;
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
    const user = UserMessageSchema.safeParse(body);
    if (user.success) {
      // The control row can close an idle turn, but repeated /sleep on a
      // parked session is itself not work that should start a native model.
      if (user.data.content.text.trim() !== '/sleep') {
        return { kind: 'page' as const, sleepState, metadata, hasUserInput: true, scanSeq, sleepCommand, blocked };
      }
      sleepCommand = true;
    }
  }
  return { kind: 'page' as const, sleepState, metadata, hasUserInput: false, scanSeq, sleepCommand, blocked };
}
