// Sprint 12: shared plumbing for scripts/backup-postgres.mjs and scripts/restore-postgres.mjs.
// Every database command runs inside the compose `postgres` container as the superuser over the local socket.
// The superuser bypasses RLS, so backups hold every tenant's rows. No password is passed on the command line.

import { spawn } from 'node:child_process';

const STDERR_CAP = 8192;
const STDOUT_CAP = 1024 * 1024;

/** Compose file and env-file flags. AZID_COMPOSE_FILES is colon separated; AZID_ENV_FILE is the interpolation file. */
export function composeArgs(env = process.env) {
  const files = (env.AZID_COMPOSE_FILES ?? 'compose.yaml:compose.prod.yaml').split(':').filter((f) => f !== '');
  const args = [];
  for (const f of files) args.push('-f', f);
  args.push('--env-file', env.AZID_ENV_FILE ?? '.env.prod');
  return args;
}

/**
 * Runs `docker compose <files> exec -T postgres <cmd...>`. `stdin` and `stdout` take 'ignore', 'pipe' or an open file
 * descriptor. Stdout is captured (trimmed, capped) only when it is 'pipe'. Resolves with the exit code and stderr.
 * @param {string[]} cmd
 * @param {{ stdin?: 'ignore' | number, stdout?: 'pipe' | 'ignore' | number, env?: NodeJS.ProcessEnv }} [opts]
 */
export function execInPostgres(cmd, opts = {}) {
  const { stdin = 'ignore', stdout = 'pipe', env = process.env } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...composeArgs(env), 'exec', '-T', 'postgres', ...cmd], {
      stdio: [stdin, stdout, 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        if (out.length < STDOUT_CAP) out += d;
      });
    }
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      if (err.length < STDERR_CAP) err += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: out.trim(), stderr: err.trim() }));
  });
}

/** Runs one SQL statement with psql as the superuser. Identifiers must be validated by the caller. */
export function psql(sql, { database = 'postgres', env = process.env } = {}) {
  return execInPostgres(['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database, '-tA', '-c', sql], { env });
}
