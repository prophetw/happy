import type { Metadata } from '@/api/types';
import type { AgyStartupFailure } from '../daemon/automationCreate';

// ACP v1 does not advertise concurrent prompt handoff. Keep unverified
// implementations on queued supplements without blocking normal sessions.
export function supportsAgyHandoff(version?: string): boolean {
  return version === '1.6.4' || version === '1.6.5';
}

export class AgyCompatibilityError extends Error {
  constructor(readonly code: AgyStartupFailure, message: string) { super(message); }
}

export function requireAgyAcp(protocolVersion: number, supportsResume: boolean): void {
  if (protocolVersion !== 1) throw new AgyCompatibilityError('AGY_ACP_PROTOCOL_UNSUPPORTED', 'AGY requires ACP protocol 1.');
  if (!supportsResume) throw new AgyCompatibilityError('AGY_ACP_LOAD_REQUIRED', 'AGY ACP must support session/load.');
}

export function isRetiredAgySession(metadata: Metadata): boolean {
  return metadata.agyEngine !== undefined ? metadata.agyEngine !== 'acp'
    : Boolean(metadata.agyConversationId && !metadata.agyAcpSessionId);
}
