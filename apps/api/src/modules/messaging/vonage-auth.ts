import { createPrivateKey, createSign, randomUUID } from 'node:crypto';

/**
 * Lifetime of one application JWT, in seconds. Vonage documents a minimum of 30 s and a maximum of 24 h; five minutes
 * keeps a leaked token short-lived. A new token is minted for every send.
 */
export const VONAGE_JWT_TTL_SECONDS = 300;

export interface VonageApplicationCredentials {
  readonly applicationId: string;
  /** The application private key (PEM, RSA). Never logged, never returned. */
  readonly privateKeyPem: string;
}

const b64url = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * Mints the RS256 JWT that authenticates a Messages API call (`Authorization: Bearer <jwt>`). The claims are the four
 * Vonage uses for application auth: application_id, iat (Unix seconds), jti (unique id) and exp (iat + 5 minutes).
 * The caller supplies `nowMs`, so the output is deterministic apart from the random jti.
 */
export function signVonageApplicationJwt(input: {
  readonly applicationId: string;
  readonly privateKeyPem: string;
  readonly nowMs: number;
}): string {
  const iat = Math.floor(input.nowMs / 1000);
  const signingInput = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({
    application_id: input.applicationId,
    iat,
    jti: randomUUID(),
    exp: iat + VONAGE_JWT_TTL_SECONDS,
  })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  return `${signingInput}.${signer.sign(input.privateKeyPem).toString('base64url')}`;
}

/** True when the PEM text parses as an RSA private key. Used at boot, so a bad key file is a boot error. */
export function isRsaPrivateKeyPem(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === 'rsa';
  } catch {
    return false;
  }
}
