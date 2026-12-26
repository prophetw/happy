/**
 * Agy Types
 *
 * Centralized type definitions for the agy integration.
 */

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
  constructor(cause?: unknown, message = 'AGY lost confirmation of the turn. The input was not retried.') {
    super(message, 'agyTurnUnconfirmed');
    this.cause = cause;
  }
}
