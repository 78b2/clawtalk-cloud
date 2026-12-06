import { execFile } from 'node:child_process';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema.js';

const FS_RECORDINGS_ROOT = '/var/lib/freeswitch/recordings';
const SAFE_REL_PATH_RE = /^[a-z0-9][a-z0-9/_-]{0,160}\.wav$/i;

function assertSafeRelPath(relPath: string): string {
  const clean = relPath.replace(/^\/+/, '');
  if (!SAFE_REL_PATH_RE.test(clean) || clean.includes('..')) {
    throw new TypeError(`Unsafe FreeSWITCH recording path: ${relPath}`);
  }
  return clean;
}

/**
 * Transfers audio files between FreeSWITCH's `/var/lib/freeswitch/recordings` directory and the API.
 * Uses `FS_RECORDINGS_DIR` when locally mounted, or falls back cleanly to non-root `docker exec -i <container>`
 * during host-side development.
 */
@Injectable()
export class FsRecordingBridgeService {
  private readonly localDir: string;
  private readonly containerName: string;

  constructor(@Inject(ConfigService) config: ConfigService<Env, true>) {
    this.localDir = config.get('FS_RECORDINGS_DIR', { infer: true }).trim();
    this.containerName = config.get('FS_CONTAINER_NAME', { infer: true }).trim();
  }

  containerPath(relPath: string): string {
    return `${FS_RECORDINGS_ROOT}/${assertSafeRelPath(relPath)}`;
  }

  async readRecording(relPath: string): Promise<Buffer | null> {
    const clean = assertSafeRelPath(relPath);
    if (this.localDir) {
      const target = path.resolve(this.localDir, clean);
      try {
        return await readFile(target);
      } catch (err) {
        // Missing is a normal outcome (nothing was recorded); anything else must not look like it.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    }
    if (!this.containerName) return null;
    const remote = `${FS_RECORDINGS_ROOT}/${clean}`;
    return new Promise((resolve, reject) => {
      execFile(
        'docker',
        ['exec', '-i', this.containerName, 'sh', '-c', '[ ! -e "$1" ] || cat "$1"', '--', remote],
        { encoding: 'buffer', maxBuffer: 300 * 1024 * 1024, timeout: 120_000, windowsHide: true },
        (err, stdout) => {
          if (err) reject(new Error('recording could not be read', { cause: err }));
          else resolve(stdout.length > 0 ? stdout : null);
        },
      );
    });
  }

  async writePrompt(relPath: string, bytes: Buffer): Promise<string> {
    const clean = assertSafeRelPath(relPath);
    const full = `${FS_RECORDINGS_ROOT}/${clean}`;
    if (this.localDir) {
      const target = path.resolve(this.localDir, clean);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
      return full;
    }
    if (!this.containerName) throw new Error('FS_RECORDINGS_DIR or FS_CONTAINER_NAME is required');
    const dir = path.posix.dirname(full);
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        'docker',
        ['exec', '-i', this.containerName, 'sh', '-c', 'mkdir -p "$1" && cat > "$2"', '--', dir, full],
        { timeout: 15_000, windowsHide: true },
        (err) => {
          if (err) reject(new Error('prompt write failed', { cause: err }));
          else resolve();
        },
      );
      child.stdin?.end(bytes);
    });
    return full;
  }

  async deleteRecording(relPath: string): Promise<void> {
    const clean = assertSafeRelPath(relPath);
    if (this.localDir) {
      await unlink(path.resolve(this.localDir, clean)).catch(() => undefined);
      return;
    }
    if (!this.containerName) return;
    await new Promise<void>((resolve) => {
      execFile(
        'docker',
        ['exec', '-i', this.containerName, 'rm', '-f', `${FS_RECORDINGS_ROOT}/${clean}`],
        { timeout: 10_000, windowsHide: true },
        () => resolve(),
      );
    });
  }
}
