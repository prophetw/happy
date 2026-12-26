import type { Metadata } from '@/api/types';

// Only enable native prompt handoff on versions verified with overlapping requests.
export const steeringVersion = '1.6.4';

export function requireAgyAcp(version: string | undefined, supportsResume: boolean): void {
  if ((version !== steeringVersion && version !== '1.5.27') || !supportsResume) {
    throw new Error(`Unsupported AGY ACP server (${version ?? 'unknown'}). Happy requires AGY 1.6.4 or 1.5.27 with session/load.`);
  }
}

export function isRetiredAgySession(metadata: Metadata): boolean {
  return metadata.agyEngine !== undefined ? metadata.agyEngine !== 'acp'
    : Boolean(metadata.agyConversationId && !metadata.agyAcpSessionId);
}
