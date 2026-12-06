import { ProviderRejectedError, ProviderUnavailableError } from './messaging.provider.js';

const PROVIDER_TIMEOUT_MS = 10_000;

/**
 * POSTs JSON to a provider and returns the parsed answer. Network errors, timeouts, 429 and 5xx mean "unavailable";
 * other non-2xx answers mean "rejected" with a short code. Neither error carries the provider's text or our body.
 */
export async function postProviderJson(
  http: typeof fetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  payload: unknown,
): Promise<unknown> {
  let res: Response;
  try {
    res = await http(url, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderUnavailableError();
  }
  if (res.status === 429 || res.status >= 500) throw new ProviderUnavailableError();
  if (!res.ok) throw new ProviderRejectedError(`http_${res.status}`);
  try {
    return await res.json();
  } catch {
    throw new ProviderRejectedError('bad_response');
  }
}
