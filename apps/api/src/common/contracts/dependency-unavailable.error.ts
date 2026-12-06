/** A backing store the request cannot proceed without (fail closed, spec 21 D2/D12/D15). */
export type Dependency = 'redis' | 'postgres' | 'esl' | 's3';

/**
 * Thrown by contract adapters when their backing store is unreachable or answers garbage. HTTP layers map it to
 * `503 {"error":"unavailable"}`. The message names the dependency only: never a key, value, URL or password.
 * The original error, if any, is kept on `cause` for server-side logs.
 */
export class DependencyUnavailableError extends Error {
  constructor(
    readonly dependency: Dependency,
    options?: { cause?: unknown },
  ) {
    super(`${dependency} unavailable`, options);
    this.name = 'DependencyUnavailableError';
  }
}
