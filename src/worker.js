// Index worker: keeps the search index, stores page text, and answers searches,
// so typing never waits on indexing. Runs after MiniSearch and search.js.

/** @type {typeof import('minisearch').default} */
// @ts-ignore MiniSearch is defined by the library loaded just before this file.
const Index = MiniSearch;

const db = openDb();
const OPTIONS = {
  fields: ['title', 'section', 'text'],
  idField: 'id',
  tokenize: indexTokens,
  processTerm: (/** @type {string} */ t) => t,
  searchOptions: { tokenize: (/** @type {string} */ s) => [s], processTerm: (/** @type {string} */ t) => t },
};
// Bump when a release changes how text is indexed; older saved indexes are then rebuilt.
const FORMAT = 6;

/** @param {string} s @returns {Promise<ArrayBuffer>} gzip-compressed text */
const gzip = (s) => new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
/** @param {ArrayBuffer|Blob} b @returns {Promise<string>} */
const gunzip = (b) => new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
let ms = new Index(OPTIONS);
let dirty = false;
/**
 * What changed after a manual was added, removed or re-read, newest last. Kept with the index
 * so every PC sees it. Capped so it stays small.
 * @typedef {{at: number, kind: 'added'|'removed'|'changed', path: string, name: string, title: string, rev?: string[], pages: number[], size: number[], modified: number[], changed?: number[], gone?: number, error?: string}} Change
 * @type {Change[]}
 */
let changelog = [];
const MAX_LOG = 400;
const MAX_PAGES = 40;
const saveLog = () => tx(db, 'kv', 'readwrite', (t) => t.objectStore('kv').put(changelog, 'changelog'));
/** @param {Change} c */
const record = (c) => { changelog.push(c); if (changelog.length > MAX_LOG) changelog = changelog.slice(-MAX_LOG); };
const squash = (/** @type {string} */ t) => t.replace(/\s+/g, ' ').trim();
/** @type {Map<number, number>} manual id -> times opened */
let opens = new Map();
/** Your corrections, which always win over what was worked out from the PDF. */
/** sources: names of the manuals folders (see the page), shared so every PC lists the same ones. */
/** @type {{fixes: Record<string, {title?: string, rev?: string, type?: string}>, typeNames: Record<string, string>, sources?: string[]}} */
let settings = { fixes: {}, typeNames: {} };
const saveSettings = () => tx(db, 'kv', 'readwrite', (t) => t.objectStore('kv').put(settings, 'settings'));

/** @param {any} m manual record: discard its pages from the index */
function discard(m) {
  for (let p = 1; p <= m.pages; p++) {
    const id = m.id * PAGE_ID + p;
    if (ms.has(id)) ms.discard(id);
  }
}

/**
 * Page text is stored as one gzip block per manual (a JSON array of its pages), so it takes a
 * fraction of the space. Page ids are manual id * PAGE_ID + page number.
 * @param {number[]} ids @returns {Promise<Map<number, string>>}
 */
async function texts(ids) {
  const need = [...new Set(ids.map((id) => Math.floor(id / PAGE_ID)))].filter((m) => !docCache.has(m));
  if (need.length) {
    /** @type {Map<number, ArrayBuffer>} */
    const raw = new Map();
    await tx(db, 'pages', 'readonly', (t) => {
      const s = t.objectStore('pages');
      for (const m of need) s.get(m).onsuccess = (e) => { const r = /** @type {IDBRequest} */ (e.target).result; if (r) raw.set(m, r); };
    });
    for (const m of need) {
      const b = raw.get(m);
      docCache.set(m, b ? JSON.parse(await gunzip(b)) : []);
    }
  }
  /** @type {Map<number, string>} */
  const out = new Map();
  for (const id of ids) {
    const m = Math.floor(id / PAGE_ID);
    const doc = docCache.get(m);
    out.set(id, doc?.[id - m * PAGE_ID - 1] ?? '');
  }
  // Most recently used last, so the oldest manuals are the ones dropped.
  for (const m of new Set(ids.map((id) => Math.floor(id / PAGE_ID)))) {
    const doc = docCache.get(m);
    if (doc) { docCache.delete(m); docCache.set(m, doc); }
  }
  while (docCache.size > 150) docCache.delete(/** @type {number} */ (docCache.keys().next().value));
  return out;
}
/** Recently read manuals (their page text), so typing another letter does not read them again. @type {Map<number, string[]>} */
const docCache = new Map();

const handlers = {
  async init() {
    const packed = await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('index'));
    opens = new Map((await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('opens'))) || []);
    settings = { fixes: {}, typeNames: {}, ...(await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('settings'))) };
    const format = await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('format'));
    changelog = (await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('changelog'))) || [];
    if (packed && format === FORMAT) {
      try { ms = Index.loadJSON(await gunzip(packed), OPTIONS); return { pages: ms.documentCount, settings, format: FORMAT }; } catch { /* rebuild below */ }
    }
    await handlers.reset();
    return { pages: 0, settings, format: FORMAT };
  },

  /** @param {{manual: any, pages: string[], log?: boolean}} a log: note the change in the changelog */
  async add({ manual, pages, log }) {
    const old = await tx(db, 'manuals', 'readonly', (t) => t.objectStore('manuals').get(manual.path));
    if (log) {
      /** @type {Change} */
      const c = {
        at: Date.now(), kind: old ? 'changed' : 'added', path: manual.path, name: manual.name,
        title: settings.fixes[manual.path]?.title || manual.title || '',
        pages: [old?.pages ?? 0, manual.pages], size: [old?.size ?? 0, manual.size], modified: [old?.modified ?? 0, manual.modified],
      };
      if (old && (old.rev || manual.rev) && old.rev !== manual.rev) c.rev = [old.rev || '', manual.rev || ''];
      if (manual.error) c.error = manual.error;
      if (old && !manual.error) {
        // Light page diff by text: a page counts as changed if no page of the old file has the same text,
        // so inserting a page early on does not flag every page after it.
        const before = await texts(Array.from({ length: old.pages }, (_, i) => old.id * PAGE_ID + i + 1));
        const oldSet = new Set([...before.values()].map(squash));
        const newSet = new Set(pages.map(squash));
        c.changed = pages.flatMap((t, i) => (oldSet.has(squash(t)) ? [] : [i + 1]));
        c.gone = [...oldSet].filter((t) => !newSet.has(t)).length;
        if (c.changed.length > MAX_PAGES) c.changed.length = MAX_PAGES;
      }
      record(c);
      await saveLog();
    }
    if (old) discard(old);
    docCache.clear();
    const packed = await gzip(JSON.stringify(pages));
    await tx(db, ['pages', 'manuals'], 'readwrite', (t) => {
      const s = t.objectStore('pages');
      if (old && old.id !== manual.id) s.delete(old.id);
      s.put(packed, manual.id);
      t.objectStore('manuals').put(manual, manual.path);
    });
    const title = `${settings.fixes[manual.path]?.title || ''} ${manual.title} ${manual.name}`;
    ms.addAll(pages.map((text, i) => ({ id: manual.id * PAGE_ID + i + 1, title, section: sectionAt(manual.sections, i + 1), text })));
    dirty = true;
  },

  /** @param {{manual: any, log?: boolean}} a */
  async remove({ manual, log }) {
    if (log) {
      record({ at: Date.now(), kind: 'removed', path: manual.path, name: manual.name, title: settings.fixes[manual.path]?.title || manual.title || '',
        pages: [manual.pages, 0], size: [manual.size, 0], modified: [manual.modified, 0] });
      await saveLog();
    }
    discard(manual);
    docCache.clear();
    await tx(db, ['pages', 'manuals'], 'readwrite', (t) => {
      t.objectStore('pages').delete(manual.id);
      t.objectStore('manuals').delete(manual.path);
    });
    dirty = true;
  },

  async reset() {
    ms = new Index(OPTIONS);
    docCache.clear();
    await tx(db, ['pages', 'manuals', 'kv'], 'readwrite', (t) => {
      t.objectStore('pages').clear();
      t.objectStore('manuals').clear();
      t.objectStore('kv').delete('index');
      t.objectStore('kv').delete('changelog');
    });
    changelog = [];
    dirty = false;
  },

  async save() {
    if (!dirty) return;
    dirty = false;
    const packed = await gzip(JSON.stringify(ms));
    await tx(db, 'kv', 'readwrite', (t) => {
      t.objectStore('kv').put(packed, 'index');
      t.objectStore('kv').put(FORMAT, 'format');
    });
  },

  /**
   * Everything another PC needs, as one gzip file: settings, the index, manuals and page text.
   * One JSON value per line (text inside JSON never holds a raw line break); a manual's pages are one line: [manual id, [page texts]].
   */
  async exportBlob() {
    const manuals = await tx(db, 'manuals', 'readonly', (t) => t.objectStore('manuals').getAll());
    /** @type {any[]} */ let keys = [];
    /** @type {ArrayBuffer[]} */ let blocks = [];
    await tx(db, 'pages', 'readonly', (t) => {
      const s = t.objectStore('pages');
      s.getAllKeys().onsuccess = (e) => { keys = /** @type {any} */ (e.target).result; };
      s.getAll().onsuccess = (e) => { blocks = /** @type {any} */ (e.target).result; };
    });
    const parts = [JSON.stringify({ format: FORMAT, settings: { ...settings, opens: [...opens] }, changelog }), '\n', JSON.stringify(ms), '\n', JSON.stringify(manuals), '\n'];
    for (let i = 0; i < keys.length; i++) parts.push(`[${keys[i]},`, await gunzip(blocks[i]), ']\n');
    return new Response(new Blob(parts).stream().pipeThrough(new CompressionStream('gzip'))).blob();
  },

  /** Replaces this PC's index with one saved by exportBlob. Returns the manuals, or null if unusable. @param {{blob: Blob}} a */
  async importBlob({ blob }) {
    const lines = (await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text()).split('\n');
    const meta = JSON.parse(lines[0]);
    if (meta.format !== FORMAT) return null;
    const next = Index.loadJSON(lines[1], OPTIONS);
    const manuals = JSON.parse(lines[2]);
    await handlers.reset();
    for (let i = 3; i < lines.length; i += 40) {
      docCache.clear();
      /** @type {[number, ArrayBuffer][]} */
      const batch = [];
      for (const line of lines.slice(i, i + 40)) {
        if (!line) continue;
        const sep = line.indexOf(',');
        batch.push([Number(line.slice(1, sep)), await gzip(line.slice(sep + 1, -1))]);
      }
      await tx(db, 'pages', 'readwrite', (t) => {
        for (const [id, packed] of batch) t.objectStore('pages').put(packed, id);
      });
    }
    const packedIndex = await gzip(lines[1]);
    opens = new Map(meta.settings?.opens || []);
    settings = { fixes: meta.settings?.fixes || {}, typeNames: meta.settings?.typeNames || {}, ...(meta.settings?.sources && { sources: meta.settings.sources }) };
    changelog = meta.changelog || [];
    await tx(db, ['manuals', 'kv'], 'readwrite', (t) => {
      t.objectStore('kv').put(changelog, 'changelog');
      for (const m of manuals) t.objectStore('manuals').put(m, m.path);
      t.objectStore('kv').put(packedIndex, 'index');
      t.objectStore('kv').put(FORMAT, 'format');
      t.objectStore('kv').put([...opens], 'opens');
      t.objectStore('kv').put(settings, 'settings');
    });
    ms = next;
    dirty = false;
    return manuals;
  },

  /**
   * Saves your corrections for a manual (empty fields go back to automatic) and, optionally, a
   * plain name for a document type. A corrected name becomes searchable.
   * @param {{manual: any, fix: {title?: string, rev?: string, type?: string}, typeName?: {code: string, name: string}}} a
   */
  async fix({ manual, fix, typeName: type }) {
    const clean = Object.fromEntries(Object.entries(fix).filter(([, v]) => v));
    if (Object.keys(clean).length) settings.fixes[manual.path] = clean;
    else delete settings.fixes[manual.path];
    if (type?.code) {
      if (type.name) settings.typeNames[type.code] = type.name;
      else delete settings.typeNames[type.code];
    }
    await saveSettings();
    const ids = Array.from({ length: manual.pages }, (_, i) => manual.id * PAGE_ID + i + 1);
    const t = await texts(ids);
    await handlers.add({ manual, pages: ids.map((id) => t.get(id) ?? '') });
    await handlers.save();
    return settings;
  },

  /** Saves the list of manuals folders. @param {{sources: string[]}} a */
  async setSources({ sources }) {
    settings.sources = sources;
    await saveSettings();
    return settings;
  },

  async changes() { return changelog; },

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
        prefix: (/** @type {string} */ term) => i === last && typingLast && term.length >= 3,
        fuzzy: (/** @type {string} */ term) => (/\d/.test(term) ? false : term.length >= 7 ? 2 : term.length >= 5 ? 1 : false),
        boost: { title: 3, section: 2 },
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
    // Rank whole manuals: their best page's match type, then the strength of their best pages
    // together, so a manual that covers the subject throughout beats one stray page.
    // Rank whole manuals: first by their best match type (exact phrase, all words, some words),
    // then by how many strong pages they have of that type, so a manual that covers the subject
    // throughout beats one with a single passing mention.
    /** @type {Map<number, {tier: number, score: number, n: number}>} */
    const man = new Map();
    for (const h of list) {
      const id = Math.floor(h.id / PAGE_ID);
      const m = man.get(id) || { tier: h.tier, score: 0, n: 0 };
      if (h.tier === m.tier && m.n < 5) m.score += h.score / ++m.n;
      man.set(id, m);
    }
    const rank = (/** @type {{id: number}} */ h) => /** @type {{tier: number, score: number}} */ (man.get(Math.floor(h.id / PAGE_ID)));
    list.sort((a, b) => {
      const ma = rank(a), mb = rank(b);
      return mb.tier - ma.tier || mb.score - ma.score || Math.floor(a.id / PAGE_ID) - Math.floor(b.id / PAGE_ID) || b.tier - a.tier || b.score - a.score;
    });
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
    /** @type {Record<number, {h: string, hm: number[][], t: string, m: number[][]}>} */
    const snippets = {};
    for (const h of want) snippets[h.id] = snippet(tx1.get(h.id) ?? tx2.get(h.id) ?? '', { ...pq, terms: h.terms });
    return { hits, snippets, pq, total: list.length };
  },

  /** @param {{q: string, hits: {id: number, terms: string[]}[]}} a */
  async snippets({ q, hits }) {
    const pq = parseQuery(q);
    const t = await texts(hits.map((h) => h.id));
    /** @type {Record<number, {h: string, hm: number[][], t: string, m: number[][]}>} */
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
