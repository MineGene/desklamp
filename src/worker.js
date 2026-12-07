// Index worker: keeps the search index, stores page text, and answers searches,
// so typing never waits on indexing. Runs after MiniSearch and search.js.

/** @type {typeof import('minisearch').default} */
// @ts-ignore MiniSearch is defined by the library loaded just before this file.
const Index = MiniSearch;

const db = openDb();
const OPTIONS = {
  fields: ['title', 'text'],
  idField: 'id',
  tokenize: indexTokens,
  processTerm: (/** @type {string} */ t) => t,
  searchOptions: { tokenize: (/** @type {string} */ s) => [s], processTerm: (/** @type {string} */ t) => t },
};
// Bump when a release changes how text is indexed; older saved indexes are then rebuilt.
const FORMAT = 1;
let ms = new Index(OPTIONS);
let dirty = false;
/** @type {Map<number, number>} manual id -> times opened */
let opens = new Map();

/** @param {any} m manual record: discard its pages from the index */
function discard(m) {
  for (let p = 1; p <= m.pages; p++) {
    const id = m.id * PAGE_ID + p;
    if (ms.has(id)) ms.discard(id);
  }
}

/** @param {number[]} ids @returns {Promise<Map<number, string>>} */
async function texts(ids) {
  /** @type {Map<number, string>} */
  const out = new Map();
  await tx(db, 'pages', 'readonly', (t) => {
    const s = t.objectStore('pages');
    for (const id of ids) s.get(id).onsuccess = (e) => out.set(id, /** @type {IDBRequest} */ (e.target).result ?? '');
  });
  return out;
}

const handlers = {
  async init() {
    const json = await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('index'));
    opens = new Map((await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('opens'))) || []);
    const format = await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('format'));
    if (json && format === FORMAT) {
      try { ms = Index.loadJSON(json, OPTIONS); return { pages: ms.documentCount }; } catch { /* rebuild below */ }
    }
    await handlers.reset();
    return { pages: 0 };
  },

  /** @param {{manual: any, pages: string[]}} a */
  async add({ manual, pages }) {
    const old = await tx(db, 'manuals', 'readonly', (t) => t.objectStore('manuals').get(manual.path));
    if (old) discard(old);
    await tx(db, ['pages', 'manuals'], 'readwrite', (t) => {
      const s = t.objectStore('pages');
      if (old) s.delete(IDBKeyRange.bound(old.id * PAGE_ID, old.id * PAGE_ID + PAGE_ID - 1));
      pages.forEach((text, i) => s.put(text, manual.id * PAGE_ID + i + 1));
      t.objectStore('manuals').put(manual, manual.path);
    });
    const title = `${manual.title} ${manual.name}`;
    ms.addAll(pages.map((text, i) => ({ id: manual.id * PAGE_ID + i + 1, title, text })));
    dirty = true;
  },

  /** @param {{manual: any}} a */
  async remove({ manual }) {
    discard(manual);
    await tx(db, ['pages', 'manuals'], 'readwrite', (t) => {
      t.objectStore('pages').delete(IDBKeyRange.bound(manual.id * PAGE_ID, manual.id * PAGE_ID + PAGE_ID - 1));
      t.objectStore('manuals').delete(manual.path);
    });
    dirty = true;
  },

  async reset() {
    ms = new Index(OPTIONS);
    await tx(db, ['pages', 'manuals', 'kv'], 'readwrite', (t) => {
      t.objectStore('pages').clear();
      t.objectStore('manuals').clear();
      t.objectStore('kv').delete('index');
    });
    dirty = false;
  },

  async save() {
    if (!dirty) return;
    dirty = false;
    const json = JSON.stringify(ms);
    await tx(db, 'kv', 'readwrite', (t) => {
      t.objectStore('kv').put(json, 'index');
      t.objectStore('kv').put(FORMAT, 'format');
    });
  },

  /** @param {{manualId: number}} a */
  async opened({ manualId }) {
    opens.set(manualId, (opens.get(manualId) || 0) + 1);
    await tx(db, 'kv', 'readwrite', (t) => t.objectStore('kv').put([...opens], 'opens'));
  },

  /**
   * Ranks pages: exact phrase first, then pages with every word, then any word.
   * Within a tier: MiniSearch's score (rare words and title matches count more),
   * nudged up for manuals opened often.
   * @param {{q: string, limit?: number}} a
   */
  async search({ q, limit = 300 }) {
    const pq = parseQuery(q);
    if (!pq.slots.length) return { hits: [], pq };
    const last = pq.slots.length - 1;
    const typingLast = !/\s$/.test(q);
    /** @type {Map<number, {id: number, score: number, slots: number, terms: Set<string>, tier: number}>} */
    const acc = new Map();
    pq.slots.forEach((slot, i) => {
      const res = ms.search(slot, {
        prefix: (/** @type {string} */ term) => i === last && typingLast && term.length >= 2,
        fuzzy: (/** @type {string} */ term) => (/\d/.test(term) ? false : term.length >= 7 ? 2 : term.length >= 5 ? 1 : false),
        boost: { title: 3 },
      });
      for (const r of res) {
        let a = acc.get(r.id);
        if (!a) acc.set(r.id, (a = { id: r.id, score: 0, slots: 0, terms: new Set(), tier: 1 }));
        a.score += r.score;
        a.slots++;
        for (const t of r.terms) a.terms.add(t);
      }
    });
    const n = pq.slots.length;
    const list = [...acc.values()].sort((a, b) => b.slots - a.slots || b.score - a.score);
    const top = list.slice(0, 200);
    const tx1 = await texts(top.map((h) => h.id));
    const literal = n > 1 || pq.phrase !== pq.words[0];
    for (const h of list) {
      const text = tx1.get(h.id);
      h.tier = text !== undefined && literal && fold(text).replace(/\s+/g, ' ').includes(pq.phrase) ? 3 : h.slots === n ? 2 : 1;
      h.score *= 1 + 0.15 * Math.log2(1 + (opens.get(Math.floor(h.id / PAGE_ID)) || 0));
    }
    list.sort((a, b) => b.tier - a.tier || b.score - a.score);
    const hits = list.slice(0, limit).map((h) => ({ id: h.id, tier: h.tier, terms: [...h.terms] }));
    // Snippets for what the page shows first: up to 3 pages for each of the first 40 manuals.
    /** @type {Map<number, number>} */
    const perManual = new Map();
    const want = hits.filter((h) => {
      const m = Math.floor(h.id / PAGE_ID);
      const c = perManual.get(m) || 0;
      if (perManual.size >= 40 && !c) return false;
      perManual.set(m, c + 1);
      return c < 3;
    });
    const missing = want.filter((h) => !tx1.has(h.id)).map((h) => h.id);
    const tx2 = missing.length ? await texts(missing) : new Map();
    /** @type {Record<number, {t: string, m: number[][]}>} */
    const snippets = {};
    for (const h of want) snippets[h.id] = snippet(tx1.get(h.id) ?? tx2.get(h.id) ?? '', { ...pq, terms: h.terms });
    return { hits, snippets, pq, total: list.length };
  },

  /** @param {{q: string, hits: {id: number, terms: string[]}[]}} a */
  async snippets({ q, hits }) {
    const pq = parseQuery(q);
    const t = await texts(hits.map((h) => h.id));
    /** @type {Record<number, {t: string, m: number[][]}>} */
    const out = {};
    for (const h of hits) out[h.id] = snippet(t.get(h.id) ?? '', { ...pq, terms: h.terms });
    return out;
  },
};

onmessage = async ({ data }) => {
  try {
    const result = await handlers[/** @type {keyof typeof handlers} */ (data.type)](data);
    postMessage({ id: data.id, result });
  } catch (e) {
    postMessage({ id: data.id, error: String(/** @type {any} */ (e)?.stack || e) });
  }
};
