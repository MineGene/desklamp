// Text handling shared by the page and the index worker: storage, tokens, queries, snippets.
// Loaded as a classic script in both places, so everything here is global.

/** @typedef {{slots: any[], words: string[], phrase: string, terms?: string[]}} Query */

const DB_NAME = 'desklamp';
const PAGE_ID = 100000; // page id = manual id * PAGE_ID + page number

/** @returns {Promise<IDBDatabase>} */
function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      for (const s of ['kv', 'pages', 'manuals']) r.result.createObjectStore(s);
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/**
 * Runs fn inside one transaction and resolves with the last request's result when it commits.
 * @param {Promise<IDBDatabase>} db @param {string|string[]} stores @param {IDBTransactionMode} mode
 * @param {(tx: IDBTransaction) => IDBRequest|void} fn @returns {Promise<any>}
 */
async function tx(db, stores, mode, fn) {
  const t = (await db).transaction(stores, mode);
  const req = fn(t);
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

/**
 * Lower case and strip accents, keeping one output character per input character
 * so positions in folded text match the original.
 * @param {string} s
 */
function fold(s) {
  return s.replace(/[^\x00-\x7f]/g, (c) => c.normalize('NFKD').replace(/\p{M}/gu, '')[0] || c).toLowerCase();
}

const WORD = /[\p{L}\p{N}]+/gu;
// Words joined by - . / _ : # (part numbers, O-ring, 7/8, 4.2.1).
const COMPOUND = /[\p{L}\p{N}]+(?:[-./_:#][\p{L}\p{N}]+)+/gu;

/**
 * Index tokens: every word, plus each joined-up compound without its separators,
 * so 45-1120, 45/1120 and 451120 meet on the same token.
 * @param {string} text @returns {string[]}
 */
function indexTokens(text) {
  const t = fold(text);
  /** @type {string[]} */
  const out = t.match(WORD) || [];
  for (const c of t.match(COMPOUND) || []) out.push(c.replace(/[^\p{L}\p{N}]/gu, ''));
  return out;
}

// Words that mean the same job in maintenance manuals: a search for one also finds the others.
/** @type {Record<string, string[]>} */
const ALSO = {
  replace: ['replacement', 'removal', 'installation', 'remove', 'install'],
  replacement: ['replace', 'removal', 'installation', 'remove', 'install'],
  removal: ['remove', 'removing'],
  remove: ['removal', 'removing'],
  installation: ['install', 'installing'],
  install: ['installation', 'installing'],
  inspection: ['inspect', 'check'],
  inspect: ['inspection', 'check'],
};

/**
 * Splits a typed search into slots. Each slot is one thing the user meant, written as a
 * MiniSearch query: a word, or alternatives for a part number written several ways.
 * @param {string} q
 * @returns {Query}
 */
function parseQuery(q) {
  const t = fold(q);
  const chunks = t.split(/\s+/).map((c) => /** @type {string[]} */ (c.match(WORD) || [])).filter((w) => w.length);
  /** @type {any[]} */
  const slots = [];
  const words = [];
  for (let i = 0; i < chunks.length; i++) {
    let parts = chunks[i];
    // Neighbouring chunks with digits, like "45 1120", may be one part number.
    let j = i;
    while (j + 1 < chunks.length && /\d/.test(chunks[j].join('')) && /\d/.test(chunks[j + 1].join(''))) {
      j++;
      parts = parts.concat(chunks[j]);
    }
    if (j > i && parts.join('').length > 12) { parts = chunks[i]; j = i; }
    i = j;
    words.push(...parts);
    if (parts.length === 1 && ALSO[parts[0]]) slots.push({ combineWith: 'OR', queries: [parts[0], ...ALSO[parts[0]]] });
    else if (parts.length === 1) slots.push(parts[0]);
    else slots.push({ combineWith: 'OR', queries: [{ combineWith: 'AND', queries: parts }, parts.join('')] });
  }
  const phrase = t.replace(/\s+/g, ' ').trim();
  return { slots, words: [...new Set(words)], phrase };
}

// A numbered heading line: "11.1 Compact System Replacement", "3. Removal", "2.1.4 Install".
const HEADING = /^\d{1,2}(?:\.\d{1,2}){0,4}\.?\s+\p{Lu}[^\n]{2,90}$/u;

// A safety box label ("DANGER!", "Warning:", "CAUTION") opening a boxed notice.
const SAFETY = /^(?:danger|warning|caution|attention)\s*[!:.]?(?:\s|$)/i;

/**
 * Flags the lines that belong to a safety box: the label line and the lines after it, up to
 * the first that ends a sentence (at most 6 lines, stopping at a numbered heading).
 * @param {string[]} lines
 */
function safetyLines(lines) {
  const box = lines.map(() => false);
  for (let n = 0; n < lines.length; n++) {
    if (!SAFETY.test(lines[n])) continue;
    for (let k = n; k < Math.min(lines.length, n + 6) && (k === n || !HEADING.test(lines[k])); k++) {
      box[k] = true;
      if (k > n && /[.!]$/.test(lines[k])) break;
    }
  }
  return box;
}

/**
 * A short excerpt around the best match: the nearest numbered heading above it (h), then the
 * matching line with a line of context either side (t, line breaks kept), and ranges to highlight.
 * @param {string} text @param {Query} pq
 * @returns {{h: string, hm: number[][], t: string, m: number[][]}}
 */
function snippet(text, pq) {
  const flat = text.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\s]*/g, '\n').trim();
  const f = fold(flat.replace(/\n/g, ' '));
  let at = pq.phrase.includes(' ') ? f.indexOf(pq.phrase) : -1;
  if (at < 0) {
    for (const w of pq.words) {
      const k = findWord(f, w);
      if (k >= 0 && (at < 0 || k < at)) at = k;
    }
  }
  const lines = flat.split('\n');
  let hitLine = 0;
  for (let n = 0, pos = 0; n < lines.length; n++, pos += lines[n - 1].length + 1) {
    if (pos + lines[n].length >= Math.max(at, 0)) { hitLine = n; break; }
  }
  const box = safetyLines(lines);
  if (box[hitLine]) {
    // Prefer a matching line outside the safety boxes.
    const ok = (/** @type {string} */ l) => {
      const fl = fold(l);
      return (pq.phrase.includes(' ') && fl.includes(pq.phrase)) || pq.words.some((w) => findWord(fl, w) >= 0);
    };
    const alt = lines.findIndex((l, n) => !box[n] && ok(l));
    if (alt >= 0) hitLine = alt;
  }
  let hi = -1;
  for (let n = hitLine; n >= 0 && hitLine - n < 60; n--) if (HEADING.test(lines[n])) { hi = n; break; }
  const from = Math.max(hi + 1, hitLine - 1);
  let body = lines.slice(from, Math.min(lines.length, hitLine + 2))
    .filter((_, i) => !box[from + i] || from + i === hitLine).join('\n');
  let s = body.length > 240 ? body.slice(0, 240) : body;
  if (s !== body) s = s.slice(0, Math.max(s.lastIndexOf(' '), 40)) + '…';
  if (from > hi + 1) s = '…' + s;
  const h = hi >= 0 ? lines[hi] : '';
  return { h, hm: h ? marks(h, pq) : [], t: s, m: marks(s, pq) };
}

/** Start of w in folded text f at a word start, or -1. @param {string} f @param {string} w */
function findWord(f, w) {
  let k = -1;
  while ((k = f.indexOf(w, k + 1)) >= 0) {
    if (k === 0 || !/[\p{L}\p{N}]/u.test(f[k - 1])) return k;
  }
  return -1;
}

/**
 * Ranges in s to highlight: the whole phrase, or each word (and joined part numbers).
 * @param {string} s @param {Query} pq @returns {number[][]}
 */
function marks(s, pq) {
  const f = fold(s.replace(/\n/g, ' '));
  /** @type {number[][]} */
  const out = [];
  if (pq.phrase.includes(' ')) {
    for (let k = f.indexOf(pq.phrase); k >= 0; k = f.indexOf(pq.phrase, k + 1)) out.push([k, k + pq.phrase.length]);
  }
  if (!out.length) {
    for (const re of [WORD, COMPOUND]) {
      for (const m of f.matchAll(re)) {
        const tok = m[0].replace(/[^\p{L}\p{N}]/gu, '');
        if (pq.words.some((w) => tok.startsWith(w)) || pq.terms?.includes(tok) ||
          (re === COMPOUND && tok.startsWith(pq.words.join('')))) {
          out.push([m.index, m.index + m[0].length]);
        }
      }
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.filter((r, i) => i === 0 || r[0] >= out[i - 1][1]);
}

/**
 * The section a page is in, from the manual's bookmarks, e.g. "3 Cab Doors › 3.4 Removal".
 * @param {number[][]|undefined} sections [page, depth] pairs with titles: [page, depth, title]
 * @param {number} page
 */
function sectionAt(sections, page) {
  /** @type {string[]} */
  const path = [];
  for (const [p, depth, title] of /** @type {any[][]} */ (sections || [])) {
    if (p > page) break;
    path.length = depth;
    path[depth] = title;
  }
  return path.filter(Boolean).join(' › ');
}

// ---- Library profile: layout patterns with every word masked ----
// Only generic layout words survive masking; everything else becomes a placeholder.
const LAYOUT_WORDS = new Set(['page', 'pages', 'of', 'rev', 'revision', 'issue', 'version', 'date', 'sheet', 'chapter', 'section', 'table',
  'figure', 'appendix', 'contents', 'confidential', 'proprietary', 'restricted', 'draft', 'uncontrolled', 'controlled', 'copy', 'printed']);

/**
 * A line with its words replaced by placeholders: [n] numbers, [CODE] mixed letters and digits,
 * [LETTER] a single capital, [CAPS] and [Word] other words, [Words] runs of them.
 * @param {string} s @param {number} [max] longest result
 */
function maskLine(s, max = 60) {
  const out = s
    .replace(/[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)+/gu, (c) => (/\p{L}/u.test(c) && /\p{N}/u.test(c) ? '\u0001CODE\u0002' : c))
    .replace(/[\p{L}\p{N}]+/gu, (w) => {
      if (/^\p{N}+$/u.test(w)) return '\u0001n\u0002';
      if (/\p{N}/u.test(w)) return '\u0001CODE\u0002';
      if (LAYOUT_WORDS.has(w.toLowerCase())) return w.toLowerCase();
      if (/^\p{Lu}$/u.test(w)) return '\u0001LETTER\u0002';
      return /^\p{Lu}+$/u.test(w) ? '\u0001CAPS\u0002' : '\u0001Word\u0002';
    })
    .replace(/(?:\u0001(?:Word|CAPS)\u0002 ){1,}\u0001(?:Word|CAPS)\u0002/g, '\u0001Words\u0002')
    .replace(/\p{M}/gu, '')
    .replace(/\u0001/g, '[').replace(/\u0002/g, ']')
    .replace(/\s+/g, ' ').trim();
  return out.slice(0, max);
}

/** A file name's shape only: letters A/a, digits 9, separators kept. @param {string} name */
const maskName = (name) => name.replace(/\.pdf$/i, '').replace(/\p{Lu}/gu, 'A').replace(/\p{Ll}/gu, 'a').replace(/\p{N}/gu, '9');

/**
 * Masked patterns of the first and last lines of each page that repeat on at least 30% of pages.
 * @param {string[]} pages @returns {{h: [string, number][], f: [string, number][]}}
 */
function edgePatterns(pages) {
  /** @param {(l: string[]) => string[]} pick */
  const top = (pick) => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    for (const t of pages) {
      const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
      for (const k of new Set(pick(lines).map((l) => maskLine(l)).filter(Boolean))) seen.set(k, (seen.get(k) || 0) + 1);
    }
    return /** @type {[string, number][]} */ ([...seen].filter(([, n]) => n >= Math.max(2, pages.length * 0.3)).sort((a, b) => b[1] - a[1]).slice(0, 4));
  };
  return { h: top((l) => l.slice(0, 3)), f: top((l) => l.slice(-3)) };
}

/** Where a "3 of 10" or "3/10" page number or a revision sits: 't' top, 'b' bottom, '' not found. @param {string} t @param {RegExp} re */
function edgeOf(t, re) {
  if (re.test(t.slice(0, 300))) return 't';
  return re.test(t.slice(-400)) ? 'b' : '';
}
