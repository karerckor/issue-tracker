import type { JsonObject } from './types.js';
export class TrackerError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: JsonObject = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'TrackerError';
  }
  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}
export function fail(code: string, message: string, details: JsonObject = {}): never {
  throw new TrackerError(code, message, details);
}
export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) fail('Aborted', 'Operation was cancelled');
}
