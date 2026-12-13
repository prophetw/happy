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

/** The native turn ended but the command may still be running. Keep its event stream open. */
export class AgyIncompleteTurnError extends AgyTurnError {
  constructor(timeout: boolean, readonly pendingTools: number) {
    super((timeout ? 'AGY 轮次已超时。' : 'AGY 轮次已返回。') +
      (pendingTools ? `仍有 ${pendingTools} 个工具未确认结束。` : '执行结果未确认。') +
      '未自动重试，请先核对执行结果，避免重复操作。',
      timeout ? 'agyPrintTimeout' : 'agyToolsPending', 'partial');
  }
}

export class AgyTurnUnconfirmedError extends AgyTurnError {
  constructor(cause?: unknown, message = 'AGY lost confirmation of the turn. The input was not retried.') {
    super(message, 'agyTurnUnconfirmed');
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
