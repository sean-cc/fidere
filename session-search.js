// ── Session transcript index ───────────────────────────────────────────────
// The sidebar only knows a session's label and first message, so searching for
// something said three weeks ago used to find nothing. This module reads pi's
// JSONL session files directly and keeps the searchable text in memory: user
// and assistant messages only — no system prompt, no thinking, no tool output.
// Those are either repeated in every session (the system prompt) or far larger
// than the conversation itself (tool results: ~270 MB of session files hold
// ~2 MB of actual dialogue).
//
// A cold pass over every file costs about half a second for 270 MB, so the
// entries are cached per file by (mtime, size). A later search re-parses only
// the sessions that changed — normally the one currently being written to.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const MAX_HITS_PER_SESSION = 3;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;
const READ_CONCURRENCY = 8;
const MAX_QUERY_WORDS = 8;

/** file -> { mtimeMs, size, id, entries: [{ role, text }] } */
const cache = new Map();
let indexing = null;

/**
 * Session files live one directory per project below pi's sessions dir. The
 * layout is shallow by design, but walk a couple of levels so a future nesting
 * change does not silently hide half the history.
 */
async function listSessionFiles(root, depth = 0) {
  const files = [];
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory() && depth < 2) {
      files.push(...await listSessionFiles(full, depth + 1));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(full);
    }
  }
  return files;
}

/** Plain text of one message, or '' for anything that is not dialogue. */
function messageText(message) {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

async function readSessionFile(file, stat) {
  const entries = [];
  let id = path.basename(file).replace(/\.jsonl$/, '').split('_').pop() || '';
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      // Cheap pre-filter: JSON.parse on the multi-megabyte tool rows is the
      // only expensive part of a full pass, and they can never match.
      if (!line.includes('"type":"message"') && !line.startsWith('{"type":"session"')) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === 'session' && record.id) {
        id = record.id;
        continue;
      }
      if (record.type !== 'message') continue;
      const text = messageText(record.message);
      if (text.trim()) entries.push({ role: record.message.role, text });
    }
  } catch (err) {
    console.warn(`Could not index session ${path.basename(file)}: ${err.message}`);
  } finally {
    reader.close();
    stream.destroy();
  }
  return { mtimeMs: stat.mtimeMs, size: stat.size, id, entries };
}

async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

/**
 * Bring the cache up to date. Concurrent callers share one pass: two requests
 * arriving together must not read every file twice.
 */
export function ensureSessionIndex(root) {
  if (indexing) return indexing;
  indexing = (async () => {
    const files = new Set(await listSessionFiles(root));
    for (const file of cache.keys()) {
      if (!files.has(file)) cache.delete(file);
    }
    await mapLimit([...files], READ_CONCURRENCY, async (file) => {
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        cache.delete(file);
        return;
      }
      const cached = cache.get(file);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return;
      cache.set(file, await readSessionFile(file, stat));
    });
    return cache;
  })().finally(() => { indexing = null; });
  return indexing;
}

// Fire-and-forget warm-up after server start so the first search is not the
// request that pays for the cold pass.
export function warmSessionIndex(root) {
  ensureSessionIndex(root).catch((err) => {
    console.warn(`Session index warm-up failed: ${err.message}`);
  });
}

function tokenize(query) {
  const words = [...new Set(String(query || '').toLowerCase().split(/\s+/).filter(Boolean))];
  return words.slice(0, MAX_QUERY_WORDS);
}

function snippetAround(text, words) {
  const lower = text.toLowerCase();
  let at = -1;
  let length = 0;
  for (const word of words) {
    const found = lower.indexOf(word);
    if (found >= 0 && (at < 0 || found < at)) {
      at = found;
      length = word.length;
    }
  }
  if (at < 0) return '';
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + length + SNIPPET_AFTER);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * Search every indexed session. All words must appear somewhere in the same
 * message (AND, not OR), which is what people expect from a second word.
 *
 * Returns [{ file, id, score, hits: [{ role, snippet }] }] sorted by relevance.
 */
export async function searchSessionTranscripts(root, query, { limit = 40 } = {}) {
  const words = tokenize(query);
  if (words.length === 0) return [];
  await ensureSessionIndex(root);

  const results = [];
  for (const [file, session] of cache) {
    let score = 0;
    const hits = [];
    for (const entry of session.entries) {
      const lower = entry.text.toLowerCase();
      if (!words.every(word => lower.includes(word))) continue;
      // A prompt is a stronger signal than a long reply: the reader remembers
      // what they asked, not the wording of an answer 40 messages later.
      score += entry.role === 'user' ? 3 : 1;
      if (hits.length < MAX_HITS_PER_SESSION) {
        const snippet = snippetAround(entry.text, words);
        if (snippet) hits.push({ role: entry.role, snippet });
      }
    }
    if (score > 0) results.push({ file, id: session.id, score, hits });
  }

  results.sort((a, b) => b.score - a.score);
  return results.slice(0, limit);
}

/**
 * Plain user/assistant text of one session, straight from the warm index.
 * Used to generate the session title; [] means the session is not indexed (or
 * has no dialogue yet), which is a reason to wait, not a reason to fail.
 */
export async function sessionDialogue(root, { id, file } = {}) {
  await ensureSessionIndex(root);
  if (file) {
    const byFile = cache.get(file);
    if (byFile) return byFile.entries;
  }
  if (!id) return [];
  for (const session of cache.values()) {
    if (session.id === id) return session.entries;
  }
  return [];
}

/** Test hook: forget the cache so a fixture directory is read from scratch. */
export function resetSessionIndex() {
  cache.clear();
  indexing = null;
}
