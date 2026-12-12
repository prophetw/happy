/**
 * Daemon-specific types (not related to API/server communication)
 */

import { Metadata } from '@/api/types';
import { ChildProcess } from 'child_process';

export interface SessionEncryptionData {
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  metadataVersion: number;
  agentStateVersion: number;
}

export interface CodexSessionSleepRequest {
  sessionId: string;
  pid: number;
  threadId: string;
  afterSeq: number;
  proof: string;
  /** Absent for the explicit /sleep command. */
  trigger?: 'idle';
  resume?: { permissionMode?: string; model?: string; effort?: string };
}

export type CodexSessionSleepDecision =
  | { status: 'accepted'; reason?: string }
  | { status: 'rejected'; reason?: string };

/**
 * Session tracking for daemon
 */
export interface TrackedSession {
  startedBy: 'daemon' | string;
  happySessionId?: string;
  happySessionMetadataFromLocalWebhook?: Metadata;
  encryption?: SessionEncryptionData;
  pid: number;
  childProcess?: ChildProcess;
  sleepGeneration?: string;
  error?: string;
  directoryCreated?: boolean;
  message?: string;
  /** tmux session identifier (format: session:window) */
  tmuxSessionId?: string;
  /** Workspace supplied by the daemon's automation create or resume. */
  taskWorkspaceID?: string;
  handoff?: ReturnType<typeof import('./automationHandoff').recoverTaskOwner>;
}
