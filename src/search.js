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

/**
 * About 180 characters around the best match, with ranges to highlight.
 * @param {string} text @param {Query} pq
 * @returns {{t: string, m: number[][]}}
 */
function snippet(text, pq) {
  const flat = text.replace(/\s+/g, ' ');
  const f = fold(flat);
  let at = pq.phrase.includes(' ') ? f.indexOf(pq.phrase) : -1;
  if (at < 0) {
    for (const w of pq.words) {
      const k = findWord(f, w);
      if (k >= 0 && (at < 0 || k < at)) at = k;
    }
  }
  const start = Math.max(0, at < 0 ? 0 : at - 60);
  let s = flat.slice(start, start + 180);
  if (start > 0) s = '…' + s.slice(s.indexOf(' ') + 1);
  if (start + 180 < flat.length) s = s.slice(0, s.lastIndexOf(' ')) + '…';
  return { t: s, m: marks(s, pq) };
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
  const f = fold(s);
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
