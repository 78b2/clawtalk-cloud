import type { InventoryNumber } from '@azidtalk/shared-types';
import { InMemoryNumberProvider } from './in-memory-number-provider.js';
import { NumberProviderUnconfiguredError, type NumberProvider, type OwnedNumber } from './number-provider.port.js';
import { TelnyxNumberProvider } from './telnyx-number-provider.js';
import { VonageNumberProvider } from './vonage-number-provider.js';

/**
 * The carrier the platform is set up to use (vault 42, Sprint 12). Naming it here does not select it: the switch
 * `NUMBER_PROVIDER` must still be set to this value in the environment, together with its key. Vonage and Telnyx
 * stay available behind their own switches and are never chosen by default.
 */
export const INTENDED_NUMBER_PROVIDER = 'telnyx';

/**
 * Which provider is wired:
 * - `telnyx`: `NUMBER_PROVIDER=telnyx` AND a non-empty `TELNYX_API_KEY`. The intended carrier (see above).
 * - `vonage`: `NUMBER_PROVIDER=vonage` AND non-empty `VONAGE_API_KEY` AND `VONAGE_API_SECRET` (Sprint 12, vault 38).
 * - `memory`: the in-memory test double. Only when `NUMBER_PROVIDER` is unset or `memory` AND `NODE_ENV` is explicitly
 *   `development` or `test`. An unset `NODE_ENV` does not count, so a process that forgot it never gets the double.
 * - `unconfigured`: everything else (no switch in production, a carrier selected without its keys, an unknown value).
 *   Every call refuses before any network I/O. Boot still succeeds, so the rest of the API keeps working.
 */
export type NumberProviderMode = 'memory' | 'telnyx' | 'vonage' | 'unconfigured';

export interface SelectedNumberProvider {
  provider: NumberProvider;
  mode: NumberProviderMode;
  /**
   * The names (never the values) of the variables that must be set before the selected mode can serve calls. Empty when
   * nothing is missing. The module logs these names at boot, so an operator sees what to set.
   */
  missing: string[];
}

/** Refuses every call. Never sends anything, and never echoes the configuration. */
export class UnconfiguredNumberProvider implements NumberProvider {
  search(): Promise<InventoryNumber[]> {
    return Promise.reject(new NumberProviderUnconfiguredError());
  }
  quote(): Promise<InventoryNumber | null> {
    return Promise.reject(new NumberProviderUnconfiguredError());
  }
  order(): Promise<OwnedNumber> {
    return Promise.reject(new NumberProviderUnconfiguredError());
  }
  release(): Promise<void> {
    return Promise.reject(new NumberProviderUnconfiguredError());
  }
  listOwned(): Promise<OwnedNumber[]> {
    return Promise.reject(new NumberProviderUnconfiguredError());
  }
}

const isSet = (env: Readonly<Record<string, string | undefined>>, name: string): boolean => (env[name] ?? '').trim() !== '';

export function createNumberProvider(env: Readonly<Record<string, string | undefined>>): SelectedNumberProvider {
  const switchValue = (env.NUMBER_PROVIDER ?? '').trim().toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? '').trim();
  const testDoubleAllowed = nodeEnv === 'development' || nodeEnv === 'test';
  const unconfigured = (missing: string[]): SelectedNumberProvider => ({
    provider: new UnconfiguredNumberProvider(),
    mode: 'unconfigured',
    missing,
  });

  if (switchValue === 'telnyx') {
    if (!isSet(env, 'TELNYX_API_KEY')) return unconfigured(['TELNYX_API_KEY']);
    const apiKey = (env.TELNYX_API_KEY ?? '').trim();
    return { provider: new TelnyxNumberProvider({ apiKey }), mode: 'telnyx', missing: [] };
  }

  if (switchValue === 'vonage') {
    const missing = ['VONAGE_API_KEY', 'VONAGE_API_SECRET'].filter((name) => !isSet(env, name));
    if (missing.length > 0) return unconfigured(missing);
    const apiKey = (env.VONAGE_API_KEY ?? '').trim();
    const apiSecret = (env.VONAGE_API_SECRET ?? '').trim();
    return { provider: new VonageNumberProvider({ apiKey, apiSecret }), mode: 'vonage', missing: [] };
  }

  if ((switchValue === '' || switchValue === 'memory') && testDoubleAllowed) {
    return { provider: new InMemoryNumberProvider(), mode: 'memory', missing: [] };
  }
  // No usable switch (empty, unknown, or `memory` outside development and test). The switch is the missing variable.
  return unconfigured(['NUMBER_PROVIDER']);
}
