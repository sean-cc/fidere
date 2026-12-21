// ── Session titles ─────────────────────────────────────────────────────────
// A session's user-given name lives in the transcript itself (`session_info`
// entries written by pi and by the rename API here), so it stays visible in the
// TUI too. Everything in this file is about the other half: sessions nobody has
// named yet used to show the first line of the question in the sidebar, which
// says what was typed, not what the conversation turned out to be about.
//
// Generated titles are kept in one small JSON file next to pi's config rather
// than inside the transcripts, for three reasons: the JSONL files stay exactly
// as pi wrote them, a generated title can never be mistaken for a name the user
// chose, and regenerating or dropping one is a write to this file instead of an
// append to a transcript that may be megabytes long.
import fs from 'node:fs';
import path from 'node:path';

const MAX_TITLE_CHARS = 60;
// A session is only retried after a failure this long; without it a provider
// that is down would be asked once per sidebar refresh, forever.
const RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * Tidy up whatever a model wrote into a title: one line, no quotes around it,
 * no "标题：" prefix, no trailing full stop. A model that returns a paragraph
 * still yields a usable first line rather than an empty entry.
 */
export function cleanTitle(value) {
  let text = String(value ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
  text = text.replace(/^(标题|会话标题|title)\s*[:：]\s*/i, '');
  text = text.replace(/^["'“”‘’「」『』《》]+/, '').replace(/["'“”‘’「」『』《》]+$/, '');
  text = text.replace(/[。.!！?？；;，,]+$/, '').trim();
  return text.slice(0, MAX_TITLE_CHARS).trim();
}

/**
 * @param {object} options
 * @param {string} options.file            where generated titles are stored
 * @param {(session: {id: string, file?: string}) => Promise<string>} options.generate
 *        returns a raw title ('' when there is nothing to name yet)
 * @param {object} [options.logger]
 * @param {number} [options.maxPerRun]     how many sessions may be titled in one process
 */
export function createSessionTitles({ file, generate, logger = console, maxPerRun = 80 }) {
  /** id -> { title, at } */
  const titles = new Map();
  /** [{ id, file }] waiting for the single worker */
  const queue = [];
  /** id -> last attempt timestamp (ms) */
  const attempted = new Map();
  const queued = new Set();
  let running = false;
  let started = 0;
  let currentId = null;

  load();

  function load() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return; // no file yet (or an unreadable one): start empty, never fail the sidebar
    }
    if (!raw || typeof raw !== 'object' || !raw.titles) return;
    for (const [id, entry] of Object.entries(raw.titles)) {
      const title = cleanTitle(entry?.title);
      if (id && title) titles.set(id, { title, at: entry?.at || null });
    }
  }

  function save() {
    const payload = { version: 1, titles: {} };
    for (const [id, entry] of titles) payload.titles[id] = entry;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
      fs.renameSync(tmp, file); // rename so a crash mid-write cannot truncate the store
    } catch (err) {
      logger.warn?.(`Could not save session titles: ${err.message}`);
    }
  }

  function get(id) {
    return titles.get(id)?.title || '';
  }

  function isPending(id) {
    return queued.has(id) || currentId === id;
  }

  /**
   * Ask for a generated title for this session, once. Called from the sidebar
   * list on every refresh, so every guard here matters: an existing title, an
   * in-flight request, a recent failure and the per-process cap all answer
   * "nothing to do" instead of starting another model call.
   */
  function ensureQueued(session, { front = false } = {}) {
    const id = session?.id;
    if (!id || titles.has(id) || queued.has(id) || currentId === id) return false;
    if (started >= maxPerRun) return false;
    const last = attempted.get(id);
    if (last && Date.now() - last < RETRY_AFTER_MS) return false;
    const job = { id, file: session.file || null };
    // `front` is for a name the user just cleared: that title is wanted now,
    // not after a backlog of untitled history.
    if (front) queue.unshift(job);
    else queue.push(job);
    queued.add(id);
    started += 1;
    void drain();
    return true;
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        currentId = job.id;
        try {
          const title = cleanTitle(await generate(job));
          if (title) {
            titles.set(job.id, { title, at: new Date().toISOString() });
            save();
          } else {
            attempted.set(job.id, Date.now());
          }
        } catch (err) {
          attempted.set(job.id, Date.now());
          logger.warn?.(`Could not generate a title for ${job.id}: ${err.message}`);
        } finally {
          queued.delete(job.id);
          currentId = null;
        }
      }
    } finally {
      running = false;
    }
  }

  /** Drop the generated title (used when the user renames or deletes a session). */
  function forget(id) {
    if (titles.delete(id)) save();
  }

  /**
   * Make a manual name win. The generated title is dropped rather than kept
   * as a fallback: clearing a manual name should get a fresh title for the
   * conversation as it stands now, not resurrect an old guess.
   */
  function clearGenerated(id) {
    attempted.delete(id);
    forget(id);
  }

  /** Resolves when the queue has drained. Test hook. */
  function idle() {
    return new Promise((resolve) => {
      const check = () => {
        if (!running && queue.length === 0) resolve();
        else setTimeout(check, 25);
      };
      check();
    });
  }

  return {
    get,
    isPending,
    ensureQueued,
    forget,
    clearGenerated,
    idle,
    /** Test hook. */
    _resetAttempts() { attempted.clear(); started = 0; },
  };
}
