/*
 * Guards what npm publishes.
 *
 * npm ships exactly what `files` matches, and nothing checked the result
 * before an installed copy ran. 1.2.0 and 1.2.1 shipped without
 * `show-images.js` while `server.js` imported it, so every fresh
 * `npm i -g` died on the first start with ERR_MODULE_NOT_FOUND — invisible
 * locally, because a checkout always has the file.
 *
 * The file list is taken from `npm pack --dry-run --json`, not re-derived from
 * `files`: npm also applies `.gitignore`/`.npmignore` and always adds
 * package.json/README/LICENSE, and a hand-written matcher gets those wrong.
 *
 * Three checks:
 *   - every file reachable through a relative import from an entry point is
 *     published (the bug above)
 *   - every concrete path named in `files` still exists (a rename would
 *     otherwise ship a stale list)
 *   - every resource addressed by a literal path at runtime (templates/,
 *     public/, the Swift OCR source) is published, if it exists in the tree
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

// Anything npm can start on its own, plus the modules those paths pull in.
const ENTRY_POINTS = [
  'server.js',
  'gateway.js',
  'daemon.js',
  'runner.js',
  'scripts/start.mjs',
  'scripts/setup.mjs',
];

// Directories that only exist on a machine running fidere, never in the tarball.
const RUNTIME_DIRS = new Set(['node_modules', 'workflows', 'output', 'tmp', '_workspace', '.fidere']);

const IMPORT_RE = /(?:from\s*|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g;

// npm always writes forward slashes; path.relative on Windows does not, and
// comparing the two produced a wall of false positives on the Windows runner.
function toPosix(relative) {
  return relative.split(path.sep).join('/');
}

async function readJson(relative) {
  return JSON.parse(await readFile(path.join(ROOT, relative), 'utf8'));
}

async function isFile(absolute) {
  try {
    return (await stat(absolute)).isFile();
  } catch {
    return false;
  }
}

async function exists(absolute) {
  try {
    await stat(absolute);
    return true;
  } catch {
    return false;
  }
}

// The authoritative list of what `npm publish` would upload.
function packedFiles() {
  // Node refuses to spawn a .cmd without a shell on Windows (EINVAL), which is
  // why the shell flag is platform-conditional.
  const result = spawnSync(NPM, ['pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    const reason = result.error?.message || result.stderr || result.stdout || 'no output';
    throw new Error(`npm pack --dry-run --json failed: ${reason}`);
  }
  // npm 10 prints the JSON payload on its own, on every platform; older
  // versions may prefix notices, so fall back to the last array in the output.
  const text = result.stdout.trim();
  let info;
  try {
    [info] = JSON.parse(text);
  } catch {
    const start = text.lastIndexOf('\n[');
    if (start === -1) throw new Error(`could not parse npm pack output:\n${text}`);
    [info] = JSON.parse(text.slice(start + 1));
  }
  return new Set(info.files.map((entry) => entry.path));
}

async function resolveSpecifier(from, specifier) {
  const target = path.resolve(path.dirname(from), specifier);
  if (await isFile(target)) return target;
  for (const suffix of ['.js', '.mjs', '/index.js']) {
    if (await isFile(target + suffix)) return target + suffix;
  }
  return null;
}

// Walks every relative import reachable from the entry points.
async function importClosure() {
  const seen = new Set();
  const unresolved = [];
  const queue = ENTRY_POINTS.map((entry) => path.join(ROOT, entry));

  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);

    let source;
    try {
      source = await readFile(file, 'utf8');
    } catch {
      unresolved.push(toPosix(path.relative(ROOT, file)));
      continue;
    }

    for (const [, specifier] of source.matchAll(IMPORT_RE)) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      const resolved = await resolveSpecifier(file, specifier);
      if (resolved) queue.push(resolved);
      else unresolved.push(`${toPosix(path.relative(ROOT, file))} -> ${specifier}`);
    }
  }

  return { files: [...seen].map((absolute) => toPosix(path.relative(ROOT, absolute))), unresolved };
}

// Runtime resources that are addressed by a literal path instead of an import:
// path.join(__dirname, 'templates', 'workflows'), or new URL('./x', import.meta.url).
const DIR_JOIN_RE = /path\.(?:join|resolve)\(\s*(?:__dirname|ROOT)\s*,\s*((?:['"][^'"]*['"]\s*,?\s*)+)\)/g;
const URL_JOIN_RE = /new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;

function literalSegments(list) {
  return [...list.matchAll(/['"]([^'"]*)['"]/g)].map(([, value]) => value);
}

function isRuntimeOnly(relative) {
  // Only the top-level name decides: `workflows/` is generated at runtime, but
  // `templates/workflows/` ships with the package.
  const [top] = relative.split('/');
  return top.startsWith('.') || RUNTIME_DIRS.has(top);
}

// Only paths that really exist in the checkout matter; the rest ('.git',
// '.fidere', 'workflows') are created later or never shipped on purpose.
async function runtimeResources() {
  const sources = (await readdir(ROOT, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(?:js|mjs)$/.test(entry.name))
    .map((entry) => entry.name);
  const scriptDir = path.join(ROOT, 'scripts');
  for (const entry of await readdir(scriptDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name) && !entry.name.includes('-test.')) sources.push(`scripts/${entry.name}`);
  }

  const found = new Map(); // relative path -> "file:line"
  for (const relative of sources) {
    const lines = (await readFile(path.join(ROOT, relative), 'utf8')).split('\n');
    lines.forEach((line, index) => {
      const candidates = [];
      for (const [, list] of line.matchAll(DIR_JOIN_RE)) candidates.push(literalSegments(list).join('/'));
      for (const [, target] of line.matchAll(URL_JOIN_RE)) candidates.push(target);
      for (const candidate of candidates) {
        const normalized = candidate.replace(/^\.\//, '').replace(/^\/+/, '').split('\\').join('/');
        if (!normalized || isRuntimeOnly(normalized)) continue;
        found.set(normalized, `${relative}:${index + 1}`);
      }
    });
  }
  return found;
}

test('every file reachable from an entry point is published', async () => {
  const published = packedFiles();
  const { files, unresolved } = await importClosure();

  assert.deepEqual(unresolved, [], 'entry points reference files that do not exist');

  const missing = files.filter((relative) => !published.has(relative)).sort();
  assert.deepEqual(missing, [], `add these to package.json "files": ${missing.join(', ')}`);
});

test('every concrete path in files exists', async () => {
  const entries = (await readJson('package.json')).files;
  assert.ok(Array.isArray(entries) && entries.length > 0, 'package.json needs a non-empty files list');

  const gone = [];
  for (const entry of entries) {
    if (entry.includes('*')) continue;
    const relative = entry.replace(/\/+$/, '');
    // A directory is allowed to be empty; a file must be there.
    if (!(await exists(path.join(ROOT, relative)))) gone.push(entry);
  }
  assert.deepEqual(gone, [], `package.json "files" lists paths that no longer exist: ${gone.join(', ')}`);
});

test('runtime resources addressed by a literal path are published', async () => {
  const published = packedFiles();
  const resources = await runtimeResources();
  const missing = [];

  for (const [relative, where] of resources) {
    if (!(await exists(path.join(ROOT, relative)))) continue;
    // A directory counts as published when at least one file under it is.
    const covered = [...published].some((file) => file === relative || file.startsWith(`${relative}/`));
    if (!covered) missing.push(`${relative} (${where})`);
  }

  assert.deepEqual(missing.sort(), [], `these are read at runtime but not published: ${missing.join(', ')}`);
});
