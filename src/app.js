// The page: folder access, reading PDFs, results (Top Hit, grouped by manual), preview and keys.
// Uses the globals from search.js, which loads first.
export {};

/** @typedef {{path: string, name: string, size: number, modified: number, file: () => Promise<File>}} Entry */
/** @typedef {{id: number, path: string, name: string, title: string, size: number, modified: number, pages: number, empty: number, error?: string}} Manual */
/** @typedef {{id: number, tier: number, terms: string[]}} Hit */
/** @typedef {FileSystemDirectoryHandle & {queryPermission(o: object): Promise<string>, requestPermission(o: object): Promise<string>}} Folder */
/** @typedef {{hits: Hit[], snippets: Record<number, {t: string, m: number[][]}>, pq: Query, total: number}} Results */

const $ = (/** @type {string} */ id) => /** @type {any} */ (document.getElementById(id));
const libUrl = (/** @type {string} */ id) => URL.createObjectURL(new Blob([$(id).textContent], { type: 'text/javascript' }));

/** @type {typeof import('pdfjs-dist')} */
const pdfjs = await import(libUrl('lib-pdf'));
const pdfWorkerUrl = libUrl('lib-pdf-worker');
const newPdfWorker = () => new pdfjs.PDFWorker({ port: /** @type {any} */ (new Worker(pdfWorkerUrl)) });
const DOC_OPTS = { isEvalSupported: false, enableXfa: false, stopAtErrors: false, useWasm: false };
const db = openDb();
const pageOf = (/** @type {number} */ id) => id % PAGE_ID;
const manualOf = (/** @type {number} */ id) => Math.floor(id / PAGE_ID);
const display = (/** @type {Manual} */ m) => m.name.replace(/\.pdf$/i, '');

// ---- Index worker ----
const indexer = new Worker(libUrl('lib-index-worker'));
let callNo = 0;
/** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void}>} */
const pending = new Map();
indexer.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  pending.delete(data.id);
  if (data.error) p?.reject(new Error(data.error));
  else p?.resolve(data.result);
};
/** @param {string} type @param {object} [args] @returns {Promise<any>} */
const call = (type, args = {}) => new Promise((resolve, reject) => {
  const id = ++callNo;
  pending.set(id, { resolve, reject });
  indexer.postMessage({ id, type, ...args });
});

// ---- State ----
/** @type {Map<string, Manual>} */ const manuals = new Map();
/** @type {Map<number, Manual>} */ const byId = new Map();
/** @type {Map<string, Entry>} */ let files = new Map();
/** @type {Folder|null} */ let folder = null;
let nextId = 1;
let gen = 0; // bumped by Reindex so older reading stops
/** @type {{done: number, total: number, bytes: number, totalBytes: number, start: number}|null} */
let reading = null;
/** @type {Results|null} */ let res = null;
/** @type {{el: HTMLElement, hit?: Hit, more?: number}[]} */ let opts = [];
let selected = 0;
/** @type {Set<number>} */ const expanded = new Set();

const remember = (/** @type {Manual} */ m) => { manuals.set(m.path, m); byId.set(m.id, m); nextId = Math.max(nextId, m.id + 1); };

// ---- Folder ----
/** @param {FileSystemDirectoryHandle} dir @param {string} path @param {Entry[]} out @returns {Promise<Entry[]>} */
async function listFolder(dir, path = '', out = []) {
  for await (const h of /** @type {any} */ (dir).values()) {
    if (h.kind === 'directory') await listFolder(h, `${path}${h.name}/`, out);
    else if (/\.pdf$/i.test(h.name)) {
      const f = await h.getFile();
      out.push({ path: path + h.name, name: h.name, size: f.size, modified: f.lastModified, file: () => h.getFile() });
    }
  }
  return out;
}

/** Files from the older folder picker, which asks on every visit. @param {FileList} list @returns {Entry[]} */
const listPicked = (list) => [...list].filter((f) => /\.pdf$/i.test(f.name)).map((f) => ({
  path: f.webkitRelativePath.split('/').slice(1).join('/') || f.name, name: f.name, size: f.size, modified: f.lastModified, file: async () => f,
}));

/** A manual's file, asking to reconnect the folder if needed (call from a click or key). @param {Manual} m */
async function fileOf(m) {
  const e = files.get(m.path);
  if (e) return e.file();
  if (!folder) { showNote('Choose the folder again to open manuals.'); return null; }
  if ((await folder.requestPermission({ mode: 'read' })) !== 'granted') return null;
  connect();
  /** @type {any} */ let h = folder;
  const parts = m.path.split('/');
  for (const p of parts.slice(0, -1)) h = await h.getDirectoryHandle(p);
  return (await h.getFileHandle(parts.at(-1))).getFile();
}

/**
 * Edge asks again for folder access each time a local page is opened. Rather than a separate
 * button press, ask the first time a result is picked (a click or key press lets the page ask).
 */
let asked = false;
async function askOnce() {
  if (asked || !folder || $('reconnect').hidden) return;
  asked = true;
  if ((await folder.requestPermission({ mode: 'read' })) === 'granted') connect();
}

async function connect() {
  if (!folder) return;
  $('reconnect').hidden = true;
  $('progress').textContent = 'Checking for new or changed manuals…';
  await sync(await listFolder(folder));
}

/** @param {Folder} h */
async function useFolder(h) {
  if (folder && !(await folder.isSameEntry(h))) await resetAll();
  folder = h;
  await tx(db, 'kv', 'readwrite', (t) => t.objectStore('kv').put(h, 'folder'));
  $('setup').hidden = true;
  await connect();
}

/** Brings the index up to date with the folder: read new or changed manuals, drop deleted ones. @param {Entry[]} entries */
async function sync(entries) {
  const g = gen;
  files = new Map(entries.map((e) => [e.path, e]));
  schedulePreview();
  for (const m of [...manuals.values()]) {
    if (!files.has(m.path)) {
      await call('remove', { manual: m });
      manuals.delete(m.path);
      byId.delete(m.id);
    }
  }
  const todo = entries.filter((e) => {
    const m = manuals.get(e.path);
    return !m || m.size !== e.size || m.modified !== e.modified;
  }).sort((a, b) => a.size - b.size);
  if (g === gen) await readAll(todo, g);
}

// ---- Reading PDFs ----
/** @param {Entry[]} todo @param {number} g */
async function readAll(todo, g) {
  if (!todo.length) { await call('save'); showStatus(); return; }
  const st = reading = { done: 0, total: todo.length, bytes: 0, totalBytes: todo.reduce((s, e) => s + e.size, 0), start: performance.now() };
  const readers = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  let next = 0;
  let saved = performance.now();
  showStatus();
  await Promise.all(Array.from({ length: readers }, async () => {
    const w = newPdfWorker();
    while (next < todo.length && g === gen) {
      const e = todo[next++];
      await readOne(e, w, g);
      st.done++;
      st.bytes += e.size;
      showStatus();
      refreshSoon();
      if (performance.now() - saved > 120000) { saved = performance.now(); await call('save'); }
    }
    w.destroy();
  }));
  if (g !== gen) return;
  reading = null;
  await call('save');
  showStatus();
  refreshSoon(true);
}

/** @param {Entry} e @param {any} w @param {number} g */
async function readOne(e, w, g) {
  const old = manuals.get(e.path);
  /** @type {Manual} */
  const m = { id: old?.id ?? nextId++, path: e.path, name: e.name, title: '', size: e.size, modified: e.modified, pages: 0, empty: 0 };
  /** @type {string[]} */
  const pages = [];
  let task = null;
  try {
    task = pdfjs.getDocument({ data: await (await e.file()).arrayBuffer(), worker: w, ...DOC_OPTS });
    const doc = await task.promise;
    const info = /** @type {any} */ (await doc.getMetadata().catch(() => null))?.info;
    if (typeof info?.Title === 'string') m.title = info.Title.trim();
    for (let p = 1; p <= doc.numPages && g === gen; p++) {
      const page = await doc.getPage(p);
      const t = await pageText(page);
      page.cleanup();
      if (t.trim().length < 20) m.empty++;
      pages.push(t);
    }
  } catch (err) {
    m.error = /** @type {any} */ (err)?.name === 'PasswordException' ? 'password protected' : 'could not be read';
  } finally {
    task?.destroy();
  }
  if (g !== gen) return;
  m.pages = pages.length;
  await call('add', { manual: m, pages });
  remember(m);
}

/** Page text, with spaces where the PDF leaves gaps and line breaks where lines end. @param {any} page */
async function pageText(page) {
  const tc = await page.getTextContent();
  let out = '';
  /** @type {any} */ let prev = null;
  for (const it of tc.items) {
    if (!('str' in it)) continue;
    if (prev && !prev.hasEOL && out && !/\s$/.test(out) && !/^\s/.test(it.str)) {
      const h = Math.hypot(it.transform[2], it.transform[3]) || 10;
      const gap = it.transform[4] - (prev.transform[4] + prev.width);
      if (Math.abs(it.transform[5] - prev.transform[5]) > h / 2 || gap > h * 0.15) out += ' ';
    }
    out += it.str + (it.hasEOL ? '\n' : '');
    prev = it;
  }
  return out;
}

// ---- Search and results ----
let busy = false, again = false, lastRefresh = 0;
async function runSearch(keepId = 0) {
  if (busy) { again = true; return; }
  busy = true;
  do {
    again = false;
    const q = $('q').value;
    const r = q.trim() ? await call('search', { q }) : null;
    if (again) continue;
    const keep = keepId && r?.hits.findIndex((/** @type {Hit} */ h) => h.id === keepId);
    res = r;
    if (!keepId) expanded.clear();
    render(keep && keep > 0 ? keepId : 0);
  } while (again);
  busy = false;
}

/** While reading, update the results now and then so new manuals show up. @param {boolean} [now] */
function refreshSoon(now = false) {
  if (!$('q').value.trim() || (!now && performance.now() - lastRefresh < 3000)) return;
  lastRefresh = performance.now();
  runSearch(opts[selected]?.hit?.id || -1);
}

/** @param {HTMLElement} el @param {{t: string, m: number[][]}|undefined} s */
function fillSnippet(el, s) {
  if (!s) { el.textContent = ''; return; }
  let at = 0;
  for (const [a, b] of s.m) {
    el.append(s.t.slice(at, a));
    const mk = document.createElement('mark');
    mk.textContent = s.t.slice(a, b);
    el.append(mk);
    at = b;
  }
  el.append(s.t.slice(at));
}

/** @param {Hit} h */
function optEl(h) {
  const el = document.createElement('div');
  el.className = 'opt';
  el.setAttribute('role', 'option');
  el.id = `r${h.id}`;
  const pg = document.createElement('div');
  pg.className = 'pg';
  pg.textContent = `Page ${pageOf(h.id)}`;
  const sn = document.createElement('div');
  sn.className = 'sn';
  fillSnippet(sn, res?.snippets[h.id]);
  el.append(pg, sn);
  const i = opts.length;
  opts.push({ el, hit: h });
  el.onclick = () => { askOnce(); select(i); $('q').focus(); };
  el.ondblclick = () => openHit(h);
  return el;
}

/** @param {Manual|undefined} m @param {string} [label] */
function groupEl(m, label) {
  const g = document.createElement('div');
  g.className = 'group';
  g.setAttribute('role', 'group');
  if (label) {
    g.classList.add('top');
    const l = document.createElement('div');
    l.className = 'label';
    l.textContent = label;
    g.append(l);
  }
  const h2 = document.createElement('h2');
  h2.textContent = m ? display(m) : 'Manual';
  if (m) g.dataset.path = m.path;
  const dir = m?.path.includes('/') ? m.path.slice(0, m.path.lastIndexOf('/')) : '';
  if (dir) { const s = document.createElement('small'); s.textContent = `  ${dir}`; h2.append(s); }
  g.append(h2);
  g.setAttribute('aria-label', h2.textContent || '');
  return g;
}

/** @param {number} [keepId] */
function render(keepId = 0) {
  const box = $('results');
  box.replaceChildren();
  box.dataset.q = res ? $('q').value : '';
  opts = [];
  $('q').setAttribute('aria-expanded', String(!!res?.hits.length));
  $('empty').textContent = res && !res.hits.length ? `No results for “${$('q').value.trim()}”.` : '';
  if (!res?.hits.length) { selected = 0; showStatus(); preview(); return; }
  /** @type {Map<number, Hit[]>} */
  const groups = new Map();
  for (const h of res.hits) {
    const id = manualOf(h.id);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)?.push(h);
  }
  const top = res.hits[0];
  const tg = groupEl(byId.get(manualOf(top.id)), 'Top Hit');
  tg.append(optEl(top));
  box.append(tg);
  /** @type {number[]} */
  const need = [];
  let shown = 0;
  for (const [mid, hs] of groups) {
    const rest = hs.filter((h) => h !== top);
    if (!rest.length) continue;
    if (++shown > 40) break;
    const all = expanded.has(mid);
    const g = groupEl(byId.get(mid));
    for (const h of all ? rest : rest.slice(0, 3)) {
      g.append(optEl(h));
      if (!res.snippets[h.id]) need.push(h.id);
    }
    if (rest.length > 3 && !all) {
      const more = document.createElement('div');
      more.className = 'opt more';
      more.setAttribute('role', 'option');
      more.id = `m${mid}`;
      more.textContent = `Show all ${rest.length} pages`;
      const i = opts.length;
      opts.push({ el: more, more: mid });
      more.onclick = () => { select(i); expand(mid); $('q').focus(); };
      g.append(more);
    }
    box.append(g);
  }
  if (need.length) loadSnippets(need);
  const k = keepId ? opts.findIndex((o) => o.hit?.id === keepId) : -1;
  select(k >= 0 ? k : 0, k >= 0);
  showStatus();
}

/** @param {number[]} ids */
async function loadSnippets(ids) {
  const r = res;
  if (!r) return;
  const byHit = new Map(r.hits.map((h) => [h.id, h]));
  const got = await call('snippets', { q: $('q').value, hits: ids.map((id) => ({ id, terms: byHit.get(id)?.terms || [] })) });
  if (r !== res) return;
  Object.assign(r.snippets, got);
  for (const o of opts) {
    if (o.hit && got[o.hit.id]) { const sn = /** @type {HTMLElement} */ (o.el.querySelector('.sn')); sn.replaceChildren(); fillSnippet(sn, got[o.hit.id]); }
  }
}

/** @param {number} mid */
function expand(mid) {
  expanded.add(mid);
  render(opts[selected]?.hit?.id || 0);
  // Move to the first page that was hidden (the 4th in the group; the Top Hit card comes first).
  const inGroup = opts.map((o, i) => (i > 0 && o.hit && manualOf(o.hit.id) === mid ? i : -1)).filter((i) => i >= 0);
  if (inGroup[3] !== undefined) select(inGroup[3]);
}

/** @param {number} i @param {boolean} [quiet] keep the preview if the same page */
function select(i, quiet = false) {
  if (!opts.length) return;
  selected = Math.max(0, Math.min(opts.length - 1, i));
  opts.forEach((o, k) => o.el.setAttribute('aria-selected', String(k === selected)));
  const o = opts[selected];
  $('q').setAttribute('aria-activedescendant', o.el.id);
  o.el.scrollIntoView({ block: 'nearest' });
  if (!quiet || o.hit?.id !== shownId) schedulePreview();
}

/** @param {Hit} h */
async function openHit(h) {
  const m = byId.get(manualOf(h.id));
  if (!m) return;
  const f = await fileOf(m);
  if (!f) return;
  const url = URL.createObjectURL(f);
  window.open(`${url}#page=${pageOf(h.id)}`, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 300000);
  call('opened', { manualId: m.id });
}

// ---- Preview ----
const canvas = $('pv-canvas'), markCanvas = $('pv-marks');
/** @type {{path: string, task: any, doc: any}|null} */ let pv = null;
/** @type {any} */ let pvWorker = null;
/** @type {any} */ let renderTask = null;
let pvTimer = 0, pvSeq = 0, shownId = 0;
const schedulePreview = () => { clearTimeout(pvTimer); pvTimer = setTimeout(preview, 100); };

/** @param {string} text @param {(() => void)} [action] @param {string} [label] */
function showNote(text, action, label) {
  const head = $('pv-head');
  head.textContent = text;
  if (action) {
    const b = document.createElement('button');
    b.textContent = label || 'Open';
    b.onclick = action;
    head.append(b);
  }
}

async function preview() {
  const my = ++pvSeq;
  const h = opts[selected]?.hit;
  if (!h || !res) {
    shownId = 0;
    $('pv-head').textContent = '';
    canvas.hidden = markCanvas.hidden = true;
    return;
  }
  const m = byId.get(manualOf(h.id));
  if (!m) return;
  shownId = h.id;
  showNote(`${display(m)}, page ${pageOf(h.id)}`, () => openHit(h), 'Open in Edge');
  const e = files.get(m.path);
  if (!e) {
    if (folder) showNote(`${display(m)}, page ${pageOf(h.id)}. Reconnect the folder to see the page.`, async () => { await fileOf(m); schedulePreview(); }, 'Reconnect');
    canvas.hidden = markCanvas.hidden = true;
    return;
  }
  try {
    if (pv?.path !== m.path) {
      pv?.task.destroy();
      pv = null;
      pvWorker ??= newPdfWorker();
      const task = pdfjs.getDocument({ data: await (await e.file()).arrayBuffer(), worker: pvWorker, ...DOC_OPTS });
      pv = { path: m.path, task, doc: await task.promise };
    }
    if (my !== pvSeq) return;
    const page = await pv.doc.getPage(pageOf(h.id));
    const width = $('pv-body').clientWidth - 12;
    const vp = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
    const dpr = window.devicePixelRatio || 1;
    renderTask?.cancel();
    for (const c of [canvas, markCanvas]) {
      c.width = Math.floor(vp.width * dpr);
      c.height = Math.floor(vp.height * dpr);
      c.style.width = `${vp.width}px`;
      c.style.height = `${vp.height}px`;
      c.hidden = false;
    }
    renderTask = page.render({ canvas, viewport: vp, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
    await renderTask.promise;
    if (my !== pvSeq) return;
    await highlight(page, vp, dpr, h);
  } catch (err) {
    if (/** @type {any} */ (err)?.name !== 'RenderingCancelledException' && my === pvSeq) showNote(`${display(m)}: the page could not be shown.`);
  }
}

/** Yellow boxes over the words that matched. @param {any} page @param {any} vp @param {number} dpr @param {Hit} h */
async function highlight(page, vp, dpr, h) {
  const ctx = markCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, vp.width, vp.height);
  if (!res) return;
  const pq = { ...res.pq, terms: h.terms };
  ctx.fillStyle = matchMedia('(forced-colors: active)').matches ? 'Mark' : 'rgba(255, 214, 0, 0.5)';
  for (const it of (await page.getTextContent()).items) {
    if (!it.str) continue;
    const ranges = marks(it.str, pq);
    if (!ranges.length) continue;
    const t = pdfjs.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(t[2], t[3]);
    const cw = (it.width * vp.scale) / it.str.length;
    for (const [a, b] of ranges) ctx.fillRect(t[4] + a * cw - 1, t[5] - fh * 0.95, (b - a) * cw + 2, fh * 1.25);
  }
}

// ---- Status line ----
function showStatus() {
  let pages = 0;
  for (const m of manuals.values()) pages += m.pages;
  const ms = `${manuals.size.toLocaleString()} manuals, ${pages.toLocaleString()} pages`;
  if (res) {
    const n = new Set(res.hits.map((h) => manualOf(h.id))).size;
    $('count').textContent = res.total ? `${res.total.toLocaleString()} matching pages in ${n}${res.total > res.hits.length ? '+' : ''} manuals` : 'No results';
  } else $('count').textContent = ms;
  const r = reading;
  if (r) {
    const el = performance.now() - r.start, frac = r.bytes / (r.totalBytes || 1);
    const left = frac > 0.03 ? Math.ceil((el / frac - el) / 60000) : 0;
    $('progress').textContent = `Reading manuals: ${r.done} of ${r.total}${left ? `, about ${left} min left` : ''}`;
  } else $('progress').textContent = '';
  const probs = [...manuals.values()].filter((m) => m.error || m.empty).sort((a, b) => a.name.localeCompare(b.name));
  $('problems').hidden = !probs.length;
  $('problems').querySelector('summary').textContent = `Problems (${probs.length})`;
  $('problems').querySelector('ul').replaceChildren(...probs.map((m) => {
    const li = document.createElement('li');
    li.textContent = `${m.path}: ${m.error || `${m.empty} of ${m.pages} pages have no text`}`;
    return li;
  }));
}

async function resetAll() {
  gen++;
  reading = null;
  await call('reset');
  manuals.clear();
  byId.clear();
  nextId = 1;
  res = null;
  render();
}

// ---- Events ----
$('q').addEventListener('input', () => runSearch());
$('q').addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
  const o = opts[selected];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    askOnce();
    select(selected + (e.key === 'ArrowDown' ? 1 : -1));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (o?.more) expand(o.more);
    else if (o?.hit) openHit(o.hit);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    $('q').value = '';
    runSearch();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && $('q').selectionStart === $('q').selectionEnd && o?.hit) {
    e.preventDefault();
    const m = byId.get(manualOf(o.hit.id));
    if (m) navigator.clipboard.writeText(`${display(m)}, page ${pageOf(o.hit.id)}`);
  }
});
$('pick').onclick = $('change').onclick = async () => {
  try { await useFolder(await /** @type {any} */ (window).showDirectoryPicker({ id: 'manuals', mode: 'read' })); } catch { /* cancelled */ }
};
for (const id of ['pick-old', 'recheck']) {
  $(id).onchange = () => {
    $('setup').hidden = true;
    $('recheck-wrap').hidden = false;
    sync(listPicked($(id).files));
  };
}
$('reconnect').onclick = async () => {
  if (folder && (await folder.requestPermission({ mode: 'read' })) === 'granted') connect();
};
$('reindex').onclick = async () => {
  const entries = [...files.values()];
  await resetAll();
  if (folder && (await folder.queryPermission({ mode: 'read' })) === 'granted') connect();
  else if (entries.length) sync(entries);
  else $('setup').hidden = false;
};
addEventListener('resize', schedulePreview);

// ---- Start ----
await call('init'); // clears saved data first if it was made by an older, incompatible release
for (const m of await tx(db, 'manuals', 'readonly', (t) => t.objectStore('manuals').getAll())) remember(m);
folder = (await tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get('folder'))) || null;
const canPickFolder = 'showDirectoryPicker' in window;
if (!canPickFolder) { $('pick').hidden = true; $('change').hidden = true; $('pick-old-wrap').hidden = false; }
if (folder && (await folder.queryPermission({ mode: 'read' })) === 'granted') connect();
else if (folder) $('reconnect').hidden = false;
else if (!manuals.size && !files.size) $('setup').hidden = false;
else $('recheck-wrap').hidden = false;
showStatus();
$('q').focus();
