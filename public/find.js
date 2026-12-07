// ── Find in conversation ───────────────────────────────────────────────────
// ⌘/Ctrl+F searches the transcript only, not the whole page: the sidebar, the
// composer and the metadata line are not part of the answer and would only add
// noise to the hit count.
//
// Match painting uses the CSS Custom Highlight API, which decorates ranges
// without touching a single node. That matters here: the transcript is a live
// DOM that keeps appending tokens while a turn streams, and wrapping matches in
// <mark> would fight with it (and with every cached node reference ruler.js
// holds). Browsers without the API still get navigation — the current match is
// selected with a plain Range so it is visible, while the counter stays exact.
import { t } from './i18n.js';

const MATCH_HIGHLIGHT = 'fidere-find';
const ACTIVE_HIGHLIGHT = 'fidere-find-active';

const supportsHighlights = typeof CSS !== 'undefined'
  && CSS.highlights
  && typeof Highlight === 'function';

// Nodes that are chrome rather than conversation. `.msg-aside` is the avatar
// and copy button; `.msg-meta` the timestamp, usage and edit button. Collapsed
// replies (display:none) are skipped by the visibility test below, so searching
// never jumps to text the reader cannot see.
const SKIP_SELECTOR = '.msg-aside, .msg-meta, .btn-msg-details, .welcome, button, .ruler-tip';

const SEARCH_DEBOUNCE_MS = 60;
const OBSERVE_DEBOUNCE_MS = 250;
// A single letter in a long session can match tens of thousands of times, and
// handing that many Ranges to the highlight registry freezes the page. Stop
// collecting here and say so in the counter ("2000+") instead.
const MAX_MATCHES = 2000;

export function createFind(options) {
  const {
    chatMessages,
    barEl,
    inputEl,
    countEl,
    prevBtn,
    nextBtn,
    closeBtn,
    setStickToBottom,
    onClose,
  } = options;

  let ranges = [];
  let current = -1;
  let query = '';
  let truncated = false;
  let searchTimer = 0;
  let observeTimer = 0;
  let observer = null;

  function visibleTextNode(node) {
    const parent = node.parentElement;
    if (!parent || !node.nodeValue) return false;
    if (parent.closest(SKIP_SELECTOR)) return false;
    return parent.getClientRects().length > 0;
  }

  function collect() {
    const needle = query.toLowerCase();
    const found = [];
    if (!needle) return found;

    const walker = document.createTreeWalker(chatMessages, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return visibleTextNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });

    let node = walker.nextNode();
    while (node) {
      const text = node.nodeValue.toLowerCase();
      let at = text.indexOf(needle);
      while (at !== -1) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        found.push(range);
        if (found.length >= MAX_MATCHES) {
          truncated = true;
          return found;
        }
        at = text.indexOf(needle, at + needle.length);
      }
      node = walker.nextNode();
    }
    return found;
  }

  function paint() {
    if (!supportsHighlights) {
      if (ranges[current]) {
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(ranges[current]);
      }
      return;
    }
    if (ranges.length === 0) {
      CSS.highlights.delete(MATCH_HIGHLIGHT);
      CSS.highlights.delete(ACTIVE_HIGHLIGHT);
      return;
    }
    CSS.highlights.set(MATCH_HIGHLIGHT, new Highlight(...ranges));
    if (ranges[current]) CSS.highlights.set(ACTIVE_HIGHLIGHT, new Highlight(ranges[current]));
    else CSS.highlights.delete(ACTIVE_HIGHLIGHT);
  }

  function clearPaint() {
    if (supportsHighlights) {
      CSS.highlights.delete(MATCH_HIGHLIGHT);
      CSS.highlights.delete(ACTIVE_HIGHLIGHT);
    } else if (window.getSelection()?.rangeCount) {
      window.getSelection().removeAllRanges();
    }
  }

  function updateCount() {
    if (!countEl) return;
    if (!query) {
      countEl.textContent = '';
      return;
    }
    countEl.textContent = ranges.length === 0
      ? t('find.noResults')
      : t('find.count', {
        current: current + 1,
        total: truncated ? `${MAX_MATCHES}+` : ranges.length,
      });
  }

  // Centre the match instead of using scrollIntoView: scrollIntoView would also
  // move the page and can be overridden by the transcript's stick-to-bottom
  // logic. Writing scrollTop directly is precise and the scroll listener then
  // notices the upward move and detaches from the bottom on its own.
  function reveal(range) {
    const rect = range.getBoundingClientRect();
    const box = chatMessages.getBoundingClientRect();
    const wanted = chatMessages.scrollTop + (rect.top - box.top)
      - (chatMessages.clientHeight - rect.height) / 2;
    const max = Math.max(0, chatMessages.scrollHeight - chatMessages.clientHeight);
    setStickToBottom?.(false);
    chatMessages.scrollTop = Math.min(Math.max(0, wanted), max);
  }

  function goTo(index, { scroll = true } = {}) {
    if (ranges.length === 0) {
      current = -1;
      updateCount();
      paint();
      return;
    }
    current = ((index % ranges.length) + ranges.length) % ranges.length;
    updateCount();
    paint();
    if (scroll) reveal(ranges[current]);
  }

  function search({ keepIndex = false } = {}) {
    const anchor = current;
    truncated = false;
    ranges = collect();
    if (ranges.length === 0) {
      current = -1;
      updateCount();
      paint();
      return;
    }
    goTo(keepIndex && anchor >= 0 ? Math.min(anchor, ranges.length - 1) : 0);
  }

  function scheduleSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => search(), SEARCH_DEBOUNCE_MS);
  }

  // The transcript grows while a turn streams, and a collapsed block can be
  // expanded by the reader. Either way the ranges gathered a moment ago are
  // stale, so re-collect and keep the reader on the same ordinal hit.
  function scheduleReobserve() {
    if (!observer) return;
    clearTimeout(observeTimer);
    observeTimer = setTimeout(() => {
      if (query) search({ keepIndex: true });
    }, OBSERVE_DEBOUNCE_MS);
  }

  function open() {
    if (barEl.classList.contains('hidden')) {
      barEl.classList.remove('hidden');
      observer = new MutationObserver(scheduleReobserve);
      observer.observe(chatMessages, { childList: true, characterData: true, subtree: true });
    }
    // The input keeps the last query when the bar closes, so reopening resumes
    // it — and `openWith` only has to write the box and call this.
    query = inputEl.value;
    current = -1;
    inputEl.focus();
    inputEl.select();
    if (query) {
      search();
    } else {
      ranges = [];
      updateCount();
      clearPaint();
    }
  }

  function openWith(text) {
    inputEl.value = text;
    open();
  }

  function close() {
    const hadFocus = barEl.contains(document.activeElement);
    clearTimeout(searchTimer);
    clearTimeout(observeTimer);
    observer?.disconnect();
    observer = null;
    ranges = [];
    current = -1;
    query = '';
    truncated = false;
    clearPaint();
    if (countEl) countEl.textContent = '';
    barEl.classList.add('hidden');
    if (hadFocus) onClose?.();
  }

  inputEl.addEventListener('input', () => {
    query = inputEl.value;
    current = -1;
    if (!query) {
      ranges = [];
      truncated = false;
      updateCount();
      clearPaint();
      return;
    }
    scheduleSearch();
  });

  inputEl.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (ranges.length === 0 && query) {
      search();
      return;
    }
    if (ranges.length) goTo(current + (event.shiftKey ? -1 : 1));
  });

  // Escape works from the buttons too, not just the input: after clicking ↑ a
  // few times the focus is on a button, and Esc is the obvious way out.
  barEl.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    close();
  });

  prevBtn?.addEventListener('click', () => goTo(current - 1));
  nextBtn?.addEventListener('click', () => goTo(current + 1));
  closeBtn?.addEventListener('click', close);

  return { open, openWith, close };
}
