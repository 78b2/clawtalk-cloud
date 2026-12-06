import type { TelephonyCredentialsResponse } from '@azidtalk/shared-types';

export class CredentialError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'CredentialError';
  }
}

export async function fetchDevCredentials(api: string, tenantSlug: string, extension: string): Promise<TelephonyCredentialsResponse> {
  let res: Response;
  try {
    res = await fetch(`${api.replace(/\/+$/, '')}/dev/telephony/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tenantSlug, extension }),
      cache: 'no-store',
    });
  } catch (err) {
    throw new CredentialError(`credential issuer unreachable: ${(err as Error).message}`);
  }
  if (!res.ok) throw new CredentialError(`credential issuer returned ${res.status}`, res.status);
  return (await res.json()) as TelephonyCredentialsResponse;
}

export async function fetchTelephonyCredentials(api: string, accessToken: string): Promise<TelephonyCredentialsResponse> {
  let res: Response;
  try {
    res = await fetch(`${api.replace(/\/+$/, '')}/telephony/credentials`, {
      method: 'GET',
      headers: { authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    });
  } catch (err) {
    throw new CredentialError(`credentials endpoint unreachable: ${(err as Error).message}`);
  }
  if (!res.ok) {
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string };
      if (typeof body.error === 'string') code = body.error;
    } catch {
      // Ignore parse errors
    }
    throw new CredentialError(`credentials returned ${res.status}`, res.status, code);
  }
  return (await res.json()) as TelephonyCredentialsResponse;
}
