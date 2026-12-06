import { createHash, createHmac } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DependencyUnavailableError } from '../../common/contracts/index.js';
import type { Env } from '../../config/env.schema.js';

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeS3Path(bucket: string, key: string): string {
  const cleanKey = key.replace(/^\/+/, '');
  const encodedKey = cleanKey
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `/${encodeURIComponent(bucket)}/${encodedKey}`;
}

/**
 * Lightweight AWS Signature V4 HTTP client for Garage S3 (:3900) with zero third-party SDK bloat.
 */
@Injectable()
export class S3StorageService {
  readonly endpoint: string;
  readonly region: string;
  readonly defaultBucket: string;
  private readonly accessKey: string;
  private readonly secretKey: string;

  constructor(@Inject(ConfigService) config: ConfigService<Env, true>) {
    this.endpoint = config.get('GARAGE_ENDPOINT', { infer: true }).replace(/\/+$/, '');
    this.region = config.get('GARAGE_REGION', { infer: true });
    this.defaultBucket = config.get('GARAGE_DEFAULT_BUCKET', { infer: true });
    this.accessKey = config.get('GARAGE_DEFAULT_ACCESS_KEY', { infer: true });
    this.secretKey = config.get('GARAGE_DEFAULT_SECRET_KEY', { infer: true });
  }

  get isConfigured(): boolean {
    return this.accessKey.length > 0 && this.secretKey.length > 0;
  }

  async putObject(opts: {
    bucket?: string;
    key: string;
    body: Buffer;
    contentType?: string;
  }): Promise<{ bucket: string; key: string; sizeBytes: number }> {
    const bucket = opts.bucket ?? this.defaultBucket;
    const res = await this.signedFetch('PUT', bucket, opts.key, opts.body, opts.contentType ?? 'application/octet-stream');
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new DependencyUnavailableError('s3', {
        cause: new Error(`S3 PUT ${bucket}/${opts.key} failed (${res.status}): ${detail.slice(0, 200)}`),
      });
    }
    return { bucket, key: opts.key, sizeBytes: opts.body.length };
  }

  async getObject(opts: { bucket?: string; key: string }): Promise<{ body: Buffer; contentType: string } | null> {
    const bucket = opts.bucket ?? this.defaultBucket;
    const res = await this.signedFetch('GET', bucket, opts.key, Buffer.alloc(0));
    if (res.status === 404) return null;
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new DependencyUnavailableError('s3', {
        cause: new Error(`S3 GET ${bucket}/${opts.key} failed (${res.status}): ${detail.slice(0, 200)}`),
      });
    }
    const ab = await res.arrayBuffer();
    return {
      body: Buffer.from(ab),
      contentType: res.headers.get('content-type') ?? 'audio/wav',
    };
  }

  async deleteObject(opts: { bucket?: string; key: string }): Promise<void> {
    const bucket = opts.bucket ?? this.defaultBucket;
    const res = await this.signedFetch('DELETE', bucket, opts.key, Buffer.alloc(0));
    if (!res.ok && res.status !== 404) {
      const detail = await res.text().catch(() => '');
      throw new DependencyUnavailableError('s3', {
        cause: new Error(`S3 DELETE ${bucket}/${opts.key} failed (${res.status}): ${detail.slice(0, 200)}`),
      });
    }
  }

  private async signedFetch(
    method: 'PUT' | 'GET' | 'DELETE',
    bucket: string,
    key: string,
    body: Buffer,
    contentType?: string,
  ): Promise<Response> {
    if (!this.isConfigured) {
      throw new DependencyUnavailableError('s3', { cause: new Error('Garage S3 credentials are not configured') });
    }
    const path = encodeS3Path(bucket, key);
    const url = new URL(`${this.endpoint}${path}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(body);
    const host = url.host;

    const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = [method, url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    const headers: Record<string, string> = {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (contentType && method === 'PUT') {
      headers['Content-Type'] = contentType;
    }

    try {
      return await fetch(url.toString(), {
        method,
        headers,
        body: method === 'PUT' ? new Uint8Array(body) : undefined,
        signal: AbortSignal.timeout(15_000 + Math.ceil(body.length / 1_000)),
      });
    } catch (err) {
      throw new DependencyUnavailableError('s3', { cause: err });
    }
  }
}
