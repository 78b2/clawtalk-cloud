#!/usr/bin/env node
// One-command setup for ClawTalk Cloud on your own computer: `pnpm quickstart`.
//
// It checks what is installed, explains what to do when something is missing, and then does the rest:
// packages, the .env file with generated secrets, the Docker services, the database tables, and the first
// administrator account. Every step is safe to run again. Nothing here is destructive: an existing .env is
// upgraded (missing keys added), never overwritten.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

// pnpm and docker are launched through a shell on Windows. Node warns about that (DEP0190), which only confuses
// first-time users, so the warning is hidden for this script.
process.noDeprecation = true;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWindows = process.platform === 'win32';
const REQUIRED_NODE_MAJOR = 26;
const REQUIRED_PNPM_MAJOR = 12;

const color = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const ok = (text) => console.log(`  ${color('32', '✔')} ${text}`);
const warn = (text) => console.log(`  ${color('33', '!')} ${text}`);
const step = (n, text) => console.log(`\n${color('1;36', `Step ${n}`)}  ${text}`);

/** Run a command and return its exit status and output. Never throws. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    shell: isWindows, // pnpm, docker and mkcert are .cmd/.exe shims on Windows
    ...options,
  });
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Run a command and show its output live. Returns true when it succeeded. */
function runLive(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: 'inherit',
    shell: isWindows,
    ...options,
  });
  return result.status === 0;
}

function stop(message, hint) {
  console.log(`\n${color('31', '✖ Stopped:')} ${message}`);
  if (hint) console.log(`  ${hint}`);
  console.log('\nFix the item above, then run `pnpm quickstart` again. It picks up where it stopped.\n');
  process.exit(1);
}

async function main() {
  console.log(color('1', '\nClawTalk Cloud · quick start'));
  console.log('This takes about 10 minutes the first time, mostly while Docker downloads its images.');

  // 1. Tools
  step(1, 'Checking the tools you need');

  const [major] = process.versions.node.split('.').map(Number);
  if (major !== REQUIRED_NODE_MAJOR) {
    stop(
      `Node.js ${process.versions.node} is installed, but this project needs Node.js ${REQUIRED_NODE_MAJOR}.`,
      'Download the LTS installer from https://nodejs.org and open a new terminal.',
    );
  }
  ok(`Node.js ${process.versions.node}`);

  const pnpm = run('pnpm', ['--version']);
  if (pnpm.status !== 0) {
    stop('pnpm is not installed.', 'Run `npm install -g pnpm@12.21.0`, then open a new terminal.');
  }
  const pnpmMajor = Number(pnpm.stdout.trim().split('.')[0]);
  if (pnpmMajor !== REQUIRED_PNPM_MAJOR) {
    warn(`pnpm ${pnpm.stdout.trim()} found; version ${REQUIRED_PNPM_MAJOR} is recommended. Run \`npm install -g pnpm@12.21.0\` if install fails.`);
  } else {
    ok(`pnpm ${pnpm.stdout.trim()}`);
  }

  const docker = run('docker', ['info', '--format', '{{.ServerVersion}}']);
  if (docker.status !== 0) {
    stop(
      'Docker is not running.',
      'Open Docker Desktop, wait until it shows "Engine running", then run `pnpm quickstart` again.',
    );
  }
  ok(`Docker ${docker.stdout.trim()} is running`);

  const hasMkcert = run('mkcert', ['-version']).status === 0;
  if (hasMkcert) ok('mkcert found (needed for the softphone certificate)');
  else warn('mkcert is not installed. The softphone needs it. Install it from https://github.com/FiloSottile/mkcert, then run this again.');

  // 2. Packages
  step(2, 'Installing packages (this can take a few minutes the first time)');
  if (!runLive('pnpm', ['install'])) {
    stop('pnpm install failed.', 'Read the error above. If it mentions a version, install the Node.js and pnpm versions listed in docs/getting-started.md.');
  }
  ok('Packages are installed');

  // 3. Settings
  step(3, 'Creating your settings file (.env)');
  const envFile = path.join(root, '.env');
  const envScript = path.join(root, 'scripts', 'gen-env.mjs');
  if (!existsSync(envFile)) {
    if (!runLive('node', [envScript])) stop('Could not create .env.', 'See the message above.');
    ok('.env created with new random secrets (they stay on this computer)');
  } else {
    if (!runLive('node', [envScript, '--add-missing'])) stop('Could not update .env.', 'See the message above.');
    ok('.env already exists and is up to date');
  }

  // 4. Certificate for the softphone
  step(4, 'Creating the local certificate for the softphone');
  if (hasMkcert) {
    if (runLive('node', [path.join(root, 'scripts', 'dev-certs.mjs')])) ok('Certificate ready');
    else warn('Could not create the certificate. Run `mkcert -install` once, then `pnpm certs:dev`. The web app still works.');
  } else {
    warn('Skipped. Install mkcert, then run `pnpm certs:dev`. Sign-in and the dashboard still work without it.');
  }

  // 5. Services
  step(5, 'Starting the services in Docker (PostgreSQL, Redis and the call engine)');
  if (!runLive('docker', ['compose', 'up', '-d', '--wait'])) {
    stop(
      'The services did not start.',
      'Check that Docker has enough memory (4 GB or more) and that ports 3000, 4000, 5432 and 6379 are free. Then run `pnpm quickstart` again.',
    );
  }
  ok('Services are running');

  // 6. Database tables
  step(6, 'Creating the database tables');
  const apiDir = path.join(root, 'apps', 'api');
  if (
    !runLive('node', ['--env-file-if-exists=../../.env', 'node_modules/prisma/build/index.js', 'migrate', 'deploy'], { cwd: apiDir })
  ) {
    stop('The database tables could not be created.', 'Make sure the services from step 5 are running (`docker compose ps`), then try again.');
  }
  ok('Database tables are ready');

  // 7. First administrator
  step(7, 'Creating your administrator account');
  const isInteractive = Boolean(process.stdin.isTTY);
  if (!isInteractive) {
    warn('This terminal cannot ask questions. Run `pnpm --filter @azidtalk/api admin:create` yourself when you are ready.');
  } else {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('  Create the first administrator now? (y/n) ')).trim().toLowerCase();
    rl.close();
    if (answer === 'y' || answer === 'yes') {
      runLive('pnpm', ['--filter', '@azidtalk/api', 'admin:create']);
    } else {
      warn('Skipped. Create it later with `pnpm --filter @azidtalk/api admin:create`.');
    }
  }

  console.log(`\n${color('1;32', '✔ Setup finished.')}`);
  console.log('\nTo start ClawTalk Cloud, run:\n');
  console.log('  pnpm dev\n');
  console.log('Then open http://localhost:3000 in your browser and sign in.');
  console.log('Phone numbers: see docs/phone-numbers.md. Problems: see docs/troubleshooting.md.\n');
}

main().catch((err) => stop(err instanceof Error ? err.message : String(err)));
