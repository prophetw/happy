/**
 * Agy Types
 *
 * Centralized type definitions for the agy integration.
 */

import type { PermissionMode } from '@/api/types';

export class AgyTurnCancelledError extends Error {
  constructor() {
    super('AGY turn cancelled');
    this.name = 'AgyTurnCancelledError';
  }
}

export class AgyTurnError extends Error {
  constructor(message: string, readonly errorCode: string, readonly status: 'failed' | 'partial' = 'failed') {
    super(message);
  }
}

export class AgyTurnUnconfirmedError extends AgyTurnError {
  constructor(cause?: unknown) {
    super('AGY lost confirmation of the turn. The input was not retried.', 'agyTurnUnconfirmed');
    this.cause = cause;
  }
}

/**
 * Mode configuration for an agy turn, derived from the incoming user message meta.
 */
export interface AgyMode {
  permissionMode: PermissionMode;
  model?: string;
  originalUserMessage?: string; // Original user message without system prompt
}
