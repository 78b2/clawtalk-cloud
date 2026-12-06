// Typed runtime loader for the shared stack helpers in `tests/helpers/` (lock + health gate + service restore).
// They live outside apps/api's `rootDir`, so a static import would put them in the API program and fail `tsc`
// (TS6059). A runtime import with a non-literal specifier keeps them out of the type program; the shapes below are
// the parts of their interfaces this project uses (tests/helpers/stack-guard.ts, tests/helpers/stack-health.ts).
export type ComposeMode = 'dev' | 'base';

export interface StackGuardModule {
  readonly acquireSuiteLock: (label: string) => Promise<{ release: () => void }>;
}

export interface StackHealthModule {
  readonly dockerEngineUp: () => Promise<boolean>;
  readonly ensureRequiredServicesHealthy: (log?: (msg: string) => void) => Promise<string[]>;
  readonly detectComposeMode: () => Promise<ComposeMode | null>;
  readonly restoreService: (service: string, mode: ComposeMode | null) => Promise<void>;
}

// Absolute file URLs: a relative specifier that leaves apps/api (Vite's root) gets rewritten to `/tests/...` and fails.
const SHARED = new URL('../../../../tests/helpers/', import.meta.url);
const load = (file: string) => import(/* @vite-ignore */ new URL(file, SHARED).href);

export const loadStackGuard = () => load('stack-guard.ts') as Promise<StackGuardModule>;
export const loadStackHealth = () => load('stack-health.ts') as Promise<StackHealthModule>;
