// Playwright globalTeardown: release the stack lock globalSetup took (no-op when the with-stack-lock.mjs wrapper
// holds it; the wrapper releases after Playwright exits). Exit/signal handlers in stack-lock.ts cover crashes.
import { releaseByToken, SUITE_TOKEN_ENV } from '../../helpers/stack-guard.js';

export default async function globalTeardown(): Promise<void> {
  const v = process.env[SUITE_TOKEN_ENV];
  if (!v) return;
  const sep = v.lastIndexOf('|');
  releaseByToken(v.slice(0, sep), v.slice(sep + 1));
  delete process.env[SUITE_TOKEN_ENV];
}
