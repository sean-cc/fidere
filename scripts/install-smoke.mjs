#!/usr/bin/env node
/*
 * Installs the packed tarball into an empty directory and starts it.
 *
 * This is the check nothing else in the suite can do: a checkout always has
 * every file, so only a real install from the artifact shows what npm actually
 * shipped. It catches the 1.2.0/1.2.1 class of bug (a module missing from
 * `files`), plus .gitignore surprises, a resource read by path at runtime, and
 * dependencies that only ever existed in devDependencies.
 *
 * Usage:
 *   node scripts/install-smoke.mjs            # packs, then installs
 *   node scripts/install-smoke.mjs pkg.tgz    # uses an existing tarball
 *
 * Needs network for @earendil-works/pi-coding-agent. Nothing outside the temp
 * directory is touched: HOME is redirected so pi never writes ~/.pi.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const TOKEN = 'install-smoke-token';
const START_TIMEOUT_MS = 60_000;

function fail(message) {
  console.error(`\n✖ install smoke failed: ${message}\n`);
  process.exitCode = 1;
}

let workDir = null;

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function tail(text, lines = 30) {
  return text.trim().split('\n').slice(-lines).join('\n');
}

function npm(args, options) {
  // A .cmd cannot be spawned without a shell on Windows (EINVAL); the shell
  // then parses arguments, so paths containing spaces have to be quoted here.
  const windows = process.platform === 'win32';
  const safeArgs = windows ? args.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg)) : args;
  return spawnSync(NPM, safeArgs, { encoding: 'utf8', shell: windows, ...options });
}

async function main() {
  workDir = await mkdtemp(path.join(os.tmpdir(), 'fidere-install-'));
  const app = path.join(workDir, 'app');
  const home = path.join(workDir, 'home');
  await mkdir(app, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(app, 'package.json'),
    `${JSON.stringify({ name: 'fidere-install-smoke', private: true }, null, 2)}\n`,
  );

  // Redirect HOME/USERPROFILE: pi would otherwise create ~/.pi and reuse the
  // real agent settings, which is both a side effect and a source of flakiness.
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    npm_config_cache: path.join(workDir, 'npm-cache'),
    npm_config_loglevel: 'error',
  };

  let tarball = process.argv[2];
  if (!tarball) {
    const packed = npm(['pack', '--pack-destination', workDir], { cwd: ROOT });
    if (packed.status !== 0) return fail(`npm pack failed:\n${tail(packed.stderr || packed.stdout)}`);
    tarball = path.join(workDir, packed.stdout.trim().split(/\r?\n/).pop());
  }
  tarball = path.resolve(tarball);

  console.log(`→ installing ${path.basename(tarball)} into an empty directory`);
  const installed = npm(
    ['install', tarball, '--no-audit', '--no-fund', '--omit=dev', '--loglevel=error'],
    { cwd: app, env },
  );
  if (installed.status !== 0) {
    return fail(`npm install of the tarball failed:\n${tail(installed.stderr || installed.stdout)}`);
  }

  const pkgDir = path.join(app, 'node_modules', '@sean-cc', 'fidere');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch (err) {
    return fail(`the package was not installed where expected: ${err.message}`);
  }
  console.log(`→ installed @sean-cc/fidere@${pkg.version}, starting it`);

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(pkgDir, 'server.js')], {
    cwd: app,
    env: {
      ...env,
      PORT: String(port),
      HOST: '127.0.0.1',
      FIDERE_TOKEN: TOKEN,
      FIDERE_DAEMON: 'off',
      FIDERE_KEEP_AWAKE: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    // /api/version touches neither disk nor network: it only echoes the build
    // identity, so a 200 proves the process is alive and serving.
    const deadline = Date.now() + START_TIMEOUT_MS;
    let version = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        return fail(`server exited with code ${child.exitCode} before answering:\n${tail(output)}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/version`, {
          headers: { authorization: `Bearer ${TOKEN}` },
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          version = await res.json();
          break;
        }
      } catch {
        // Not listening yet.
      }
      await sleep(300);
    }
    if (!version) return fail(`no answer from /api/version within ${START_TIMEOUT_MS / 1000}s:\n${tail(output)}`);
    if (version.version !== pkg.version) {
      return fail(`server reports version ${version.version}, tarball has ${pkg.version}`);
    }

    // The login page is served from public/, so this proves the static
    // directory made it into the package and is readable at runtime.
    const page = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) });
    const html = page.ok ? await page.text() : '';
    if (!page.ok) return fail(`GET / returned ${page.status}:\n${tail(output)}`);
    if (!/<html/i.test(html)) return fail('GET / did not return an HTML page (public/ missing from the package?)');

    if (/ERR_MODULE_NOT_FOUND|Cannot find module/.test(output)) {
      return fail(`the server reported a missing module:\n${tail(output)}`);
    }

    const published = (await readdir(pkgDir)).sort();
    console.log(`→ static page ok, ${published.length} entries in the package root`);
    console.log(`✔ install smoke passed: @sean-cc/fidere@${pkg.version} installs and starts from its tarball\n`);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

try {
  await main();
} catch (err) {
  fail(err.stack || err.message);
} finally {
  // Only clean up when the install worked; a failed run leaves the temp dir so
  // the real error can be read instead of being deleted with it.
  if (workDir && !process.exitCode) await rm(workDir, { recursive: true, force: true });
  else if (workDir) console.error(`  inspect: ${workDir}`);
}
