#!/usr/bin/env node
/*
 * Start Fidere, first checking whether a newer pi SDK is published.
 *
 * The wrapper exists so an update happens before server.js imports the SDK.
 * Interactive terminals are asked; non-interactive starts only print a hint.
 * Set FIDERE_SDK_UPDATE=off (or FIDERE_SKIP_SDK_UPDATE=1) to skip the check,
 * or FIDERE_SDK_UPDATE=auto to update without asking.
 */
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Where the user's own files, sessions and settings live. Running from a git
// clone this is the repository itself; running from a global install (`fidere`)
// it is whatever directory was invoked. package.json lives in ROOT either way,
// so the entry point is resolved absolutely.
const WORKSPACE = process.env.FIDERE_WORKSPACE || process.cwd();
const PACKAGE = '@earendil-works/pi-coding-agent';
const REGISTRY_TIMEOUT_MS = 4000;

function parseVersion(value) {
  const [core, pre = ''] = String(value).replace(/^v/, '').split('-', 2);
  const numbers = core.split('.').map((part) => Number.parseInt(part, 10) || 0);
  while (numbers.length < 3) numbers.push(0);
  return { numbers, pre };
}

/** Compare two semver-ish versions. Returns 1, 0 or -1. */
export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (left.numbers[i] !== right.numbers[i]) {
      return left.numbers[i] > right.numbers[i] ? 1 : -1;
    }
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

export async function installedSdkVersion() {
  try {
    const file = path.join(ROOT, 'node_modules', ...PACKAGE.split('/'), 'package.json');
    const pkg = JSON.parse(await readFile(file, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

export async function latestSdkVersion() {
  const registry = (process.env.FIDERE_NPM_REGISTRY
    || process.env.npm_config_registry
    || 'https://registry.npmjs.org/').replace(/\/?$/, '/');
  const name = PACKAGE.replace('/', '%2F');
  const response = await fetch(`${registry}${name}/latest`, {
    headers: { accept: 'application/json', 'User-Agent': 'fidere' },
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`registry HTTP ${response.status}`);
  const data = await response.json();
  return typeof data?.version === 'string' ? data.version : null;
}

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: 'inherit', env: process.env });
    child.on('error', () => resolve(1));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

function startServer(extraArgs) {
  const entry = path.join(ROOT, 'server.js');
  let args = [entry, ...extraArgs];
  if (extraArgs.includes('--watch')) {
    args = ['--watch', entry, ...extraArgs.filter((arg) => arg !== '--watch')];
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: WORKSPACE, stdio: 'inherit', env: process.env });
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const forward = (signal) => {
      try { child.kill(signal); } catch {}
    };
    for (const signal of signals) process.on(signal, forward);
    child.on('error', (err) => {
      console.error(`Could not start server.js: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      for (const signalName of signals) process.off(signalName, forward);
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

// `fidere restart` asks the running server to replace itself. Going through
// the server's own endpoint matters: the server is the parent of every agent
// turn and shell, so a signal from the outside would kill the caller too when
// the caller is one of those turns.
function serverBaseUrl() {
  const rawHost = process.env.FIDERE_HOST || process.env.HOST || '127.0.0.1';
  const host = rawHost === '0.0.0.0' || rawHost === '::' ? '127.0.0.1' : rawHost;
  const port = process.env.FIDERE_PORT || process.env.PORT || 3000;
  return `http://${host}:${port}`;
}

export async function restartRunningServer({ baseUrl = serverBaseUrl(), token } = {}) {
  let accessToken = String(token ?? process.env.FIDERE_TOKEN ?? '').trim();
  if (!accessToken) {
    try {
      accessToken = (await readFile(path.join(os.homedir(), '.pi', 'agent', 'fidere-token'), 'utf8')).trim();
    } catch {}
  }
  const headers = accessToken ? { Authorization: `Bearer ${accessToken}` } : {};

  let before = null;
  try {
    const res = await fetch(`${baseUrl}/api/version`, { headers, signal: AbortSignal.timeout(3000) });
    if (res.status === 401) {
      console.error('  Could not authenticate: no access token matched the running server.');
      return 1;
    }
    if (!res.ok) {
      console.error(`  ${baseUrl} answered HTTP ${res.status}; not restarting.`);
      return 1;
    }
    before = await res.json();
  } catch (err) {
    console.error(`  Fidere is not running at ${baseUrl} (${err.message}).`);
    return 1;
  }

  let res;
  try {
    res = await fetch(`${baseUrl}/api/restart`, { method: 'POST', headers, signal: AbortSignal.timeout(5000) });
  } catch (err) {
    console.error(`  Restart request failed: ${err.message}`);
    return 1;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    console.error(`  ${body.error || `HTTP ${res.status}`}`);
    return 1;
  }

  console.log('  Restarting fidere…');
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const probe = await fetch(`${baseUrl}/api/version`, { headers, signal: AbortSignal.timeout(2000) });
      if (!probe.ok) continue;
      const after = await probe.json();
      if (after.pid !== before.pid || after.startedAt !== before.startedAt) {
        console.log(`  Fidere restarted: pid ${after.pid} · v${after.version} · started ${after.startedAt}`);
        return 0;
      }
    } catch {}
  }
  console.error('  Timed out waiting for Fidere to come back.');
  return 1;
}

async function main() {
  const args = process.argv.slice(2);

  // `fidere --setup` runs the interactive key setup once and exits. It is the
  // answer to `npm run setup` for people who installed from npm: there is no
  // package.json script to run, and naming a path inside node_modules is a bad
  // thing to ask of anyone.
  if (args.includes('--setup')) {
    return run(process.execPath, [path.join(ROOT, 'scripts', 'setup.mjs')]);
  }

  if (args[0] === 'restart') {
    return restartRunningServer();
  }

  const mode = (process.env.FIDERE_SDK_UPDATE || '').toLowerCase();
  const disabled = mode === 'off' || process.env.FIDERE_SKIP_SDK_UPDATE === '1';

  if (!disabled) {
    const current = await installedSdkVersion();
    if (current) {
      let latest = null;
      try {
        latest = await latestSdkVersion();
      } catch (err) {
        if (process.env.FIDERE_SDK_UPDATE_DEBUG === '1') {
          console.warn(`[sdk] version check failed: ${err.message}`);
        }
      }

      if (latest && compareVersions(latest, current) > 0) {
        let update = mode === 'auto';
        const interactive = process.stdin.isTTY && process.stdout.isTTY;
        if (!update && interactive) {
          const answer = await ask(`\n  pi SDK ${current} → ${latest} is available. Update now and start? [y/N] `);
          update = /^y(es)?$/i.test(answer);
        } else if (!update) {
          console.log(`\n  pi SDK ${current} → ${latest} is available (non-interactive start, not updated automatically)`);
          console.log(`  To update manually: npm install --ignore-scripts --prefix ${ROOT} ${PACKAGE}@latest\n`);
        }

        if (update) {
          console.log(`\n  Updating ${PACKAGE} to ${latest}…`);
          const code = await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `${PACKAGE}@latest`]);
          if (code === 0) {
            console.log(`  Updated to ${latest}. Starting…\n`);
          } else {
            console.warn('  SDK update failed; starting with the installed version.\n');
          }
        }
      }
    }
  }

  return startServer(args);
}

/**
 * Is this file the one the user ran?
 *
 * npm installs a bin as a symlink (node_modules/.bin/fidere → scripts/start.mjs,
 * and the same for a global install), so process.argv[1] is the link while
 * import.meta.url points at the real file. Comparing the raw strings made a
 * globally installed `fidere` start nothing and exit 0 without a word; resolving
 * both sides is what makes the command work at all.
 */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
