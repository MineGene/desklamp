// The page: folder access, reading PDFs, results (Top Hit, grouped by manual), preview and keys.
// Uses the globals from search.js, which loads first.
export {};

/** @typedef {{path: string, name: string, size: number, modified: number, file: () => Promise<File>}} Entry */
/**
 * @typedef {{id: number, path: string, name: string, title: string, size: number, modified: number, pages: number, empty: number,
 *   error?: string, diag?: Diag, rev?: string, sections?: any[][], detected?: boolean, printed?: string[]}} Manual
 */
/**
 * @typedef {{empty: number[], err?: string, ts: string, sz: number[], pr: number[], bm: number, hd: number, rv: number, jk?: number, tr?: number, pi?: number,
 *   edge?: {h: [string, number][], f: [string, number][]}, rm?: number, pp?: string, rl?: string}} Diag
 * What was found while reading: edge/rm/pp/rl feed the library profile (masked patterns only, no text).
 */
/** @typedef {{id: number, tier: number, terms: string[]}} Hit */
/** @typedef {FileSystemDirectoryHandle & {queryPermission(o: object): Promise<string>, requestPermission(o: object): Promise<string>}} Folder */
/** @typedef {{hits: Hit[], snippets: Record<number, {h: string, hm: number[][], t: string, m: number[][]}>, pq: Query, total: number}} Results */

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
let indexFormat = 0; // version of the saved index layout
/**
 * Your corrections (by file path) and plain names for document types, shared with other PCs.
 * sources: names of the manuals folders, shared so every PC lists the same ones (see Folders below).
 * @type {{fixes: Record<string, {title?: string, rev?: string, type?: string}>, typeNames: Record<string, string>, sources?: string[]}}
 */
let settings = { fixes: {}, typeNames: {} };
/** @typedef {typeof settings & {sources?: string[]}} Settings */
const fixOf = (/** @type {Manual} */ m) => settings.fixes[m.path] || {};
/** A manual's friendly name: your name for it, else the heading on its first page, else its file name. */
const display = (/** @type {Manual} */ m) => fixOf(m).title || m.title || m.name.replace(/\.pdf$/i, '');
const revOf = (/** @type {Manual} */ m) => fixOf(m).rev || m.rev || '';
/** Document type code from file names like XX-YY-07-FO-0004 (two letters after a two-digit group). */
const autoType = (/** @type {Manual} */ m) => m.name.match(/-\d{2}-([A-Za-z]{2,3})-\d/)?.[1].toUpperCase() || '';
const typeOf = (/** @type {Manual} */ m) => fixOf(m).type || autoType(m);
const typeName = (/** @type {string} */ code) => settings.typeNames[code] || code;

// ---- Index worker ----
const indexer = new Worker(libUrl('lib-index-worker'));
let callNo = 0;
/** @type {Map<number, {resolve: (v: any) => void, reject: (e: Error) => void}>} */
const pending = new Map();
indexer.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  pending.delete(data.id);
  if (data.error) noteConsole('worker', data.error);
  if (data.error) p?.reject(new Error(data.error));
  else p?.resolve(data.result);
};
indexer.onerror = (e) => noteConsole('worker', e.message);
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
/** The manuals folders chosen on this PC, by source name. @type {Map<string, Folder>} */ let folders = new Map();
let nextId = 1;
let gen = 0; // bumped by Reindex so older reading stops
/** @type {{done: number, total: number, bytes: number, totalBytes: number, start: number}|null} */
let reading = null;
/** @type {Results|null} */ let res = null;
/** @type {{el: HTMLElement, hit?: Hit, more?: number}[]} */ let opts = [];
let selected = 0;
/** @type {Set<number>} */ const expanded = new Set();
let typeFilter = '*';

// A source is one manuals folder. Its name is shared between PCs; the folder itself is chosen on each PC.
// A manual's path is "name:folder/file.pdf" (names can't hold ":" and file names can't on Windows), or
// just "folder/file.pdf" for the first source, so indexes made before there were sources keep working.
const sourceIds = () => settings.sources || [''];
const sourceOf = (/** @type {string} */ path) => { const i = path.indexOf(':'); return i < 0 ? '' : path.slice(0, i); };
const inSource = (/** @type {string} */ id, /** @type {string} */ rel) => (id ? `${id}:${rel}` : rel);
const sourceLabel = (/** @type {string} */ id) => id || folders.get('')?.name || 'Main folder';
/** A readable path: "Source › folder/file". @param {string} path */
const shownPath = (path) => { const id = sourceOf(path); return id ? `${id} › ${path.slice(id.length + 1)}` : path; };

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

/** Files from the older folder picker, which asks on every visit. @param {FileList} list @param {string} id @returns {Entry[]} */
const listPicked = (list, id) => [...list].filter((f) => /\.pdf$/i.test(f.name)).map((f) => ({
  path: inSource(id, f.webkitRelativePath.split('/').slice(1).join('/') || f.name), name: f.name, size: f.size, modified: f.lastModified, file: async () => f,
}));

/**
 * A manual's file, asking for the folder if needed (call from a click or key). Without ask, only a folder that is
 * already allowed is used. @param {Manual} m @param {boolean} [ask]
 */
async function fileOf(m, ask = true) {
  const e = files.get(m.path);
  if (e) return e.file();
  const id = sourceOf(m.path);
  let root = folders.get(id);
  if (!root && viewer && ask) { await chooseFolder(id); root = folders.get(id); } // the first time a result is opened
  if (!root) { if (ask) showNote(`Choose the folder "${sourceLabel(id)}" on this PC (Folders) to open this manual.`); return null; }
  if (!(await granted(root, 'read'))) {
    if (!ask || (await root.requestPermission({ mode: 'read' })) !== 'granted') return null;
    connect(id);
  }
  try {
    /** @type {any} */ let h = root;
    const parts = m.path.slice(id ? id.length + 1 : 0).split('/');
    for (const p of parts.slice(0, -1)) h = await h.getDirectoryHandle(p);
    return await (await h.getFileHandle(parts.at(-1))).getFile();
  } catch {
    if (ask) showNote(`"${display(m)}" was not found in the folder "${sourceLabel(id)}". Choose the folder that holds it (Manuals folders).`);
    return null;
  }
}

/** Asks for the manuals folder of a source on this PC. @param {string} id */
async function chooseFolder(id) {
  try { await useFolder(await /** @type {any} */ (window).showDirectoryPicker({ id: 'manuals', mode: 'read', startIn: folders.get(id) || dataDir || 'documents' }), id); } catch { /* cancelled */ }
}

// ---- Index folder (shared through OneDrive) ----
// The index is kept in Edge on each PC for speed, and copied to a file in a OneDrive folder
// so another PC can load it in seconds instead of reading every manual again.
const DATA_FILE = 'desklamp-index.gz';
/** @type {Folder|null} */ let dataDir = null;
/**
 * Viewer mode: the DeskLamp folder can't be written to (shared with you read-only). The shared index is searched as it is;
 * nothing is saved there and the manuals folders are only asked for when a result is opened or previewed.
 */
let viewer = false;
const banner = (/** @type {string} */ text) => { $('banner').textContent = text; $('banner').hidden = !text; };

/** Switches viewer mode on or off and shows or hides what it turns off. @param {boolean} on */
function setViewer(on) {
  if (viewer !== on) { viewer = on; kvPut('viewer', on); }
  applyViewer();
}

function applyViewer() {
  $('reindex').hidden = viewer;
  $('viewer-note').hidden = !viewer;
  $('add-folder').hidden = viewer;
  $('folders-viewer').hidden = !viewer;
  // A viewer has nothing to set up except connecting the owner's manuals folders to its own copies (Connect manuals).
  for (const id of ['data', 'copy-support']) $(id).hidden = viewer;
  if (viewer) { $('recheck-wrap').hidden = true; $('setup').hidden = true; }
  showFolders();
}
const reportLabel = () => 'Save support report';

/** Leaves viewer mode: forgets the shared folder on this PC and shows the setup page. */
async function leaveViewer() {
  trail('left viewer mode');
  dataDir = null;
  await kvPut('dataDir', null);
  banner('');
  $('data-done').hidden = true;
  setViewer(false);
  $('setup').hidden = false;
}
$('viewer-leave').onclick = leaveViewer;

/** Whether this folder can be saved to: starts a save of the index file and cancels it, so nothing changes. @param {FileSystemFileHandle} h */
async function canWrite(h) {
  try {
    const w = await /** @type {any} */ (h).createWritable({ keepExistingData: true });
    await w.abort();
    return true;
  } catch { return false; }
}
const kvGet = (/** @type {string} */ k) => tx(db, 'kv', 'readonly', (t) => t.objectStore('kv').get(k));
const kvPut = (/** @type {string} */ k, /** @type {any} */ v) => tx(db, 'kv', 'readwrite', (t) => t.objectStore('kv').put(v, k)).catch(() => {});
/** @param {Folder|null} d @param {'read'|'readwrite'} mode */
const granted = async (d, mode) => !!d && (await d.queryPermission({ mode })) === 'granted';

/** Loads the shared index if another PC saved a newer one, then checks the manuals folder. */
let pulling = Promise.resolve(false);
/** @param {boolean} [always] load even if this PC already has that version */
async function pullIndex(always = false) {
  pulling = loadShared(always); // set before any wait, so a manuals check started meanwhile waits for it
  if (!(await pulling)) return;
  if (!(await connect()) && files.size) sync([...files.values()], [...new Set([...files.keys()].map(sourceOf))]);
}

/** @param {boolean} always @returns {Promise<boolean>} whether a newer index was loaded */
async function loadShared(always) {
  const write = await granted(dataDir, 'readwrite');
  if (!write && !(viewer && (await granted(dataDir, 'read')))) return false;
  /** @type {File} */ let f;
  try {
    const h = await /** @type {Folder} */ (dataDir).getFileHandle(DATA_FILE);
    if (write) setViewer(!(await canWrite(h)));
    f = await h.getFile();
  } catch { await pushIndex(); return false; }
  if (!always && f.lastModified <= ((await kvGet('syncedAt')) || 0)) return false;
  gen++;
  reading = null;
  $('progress').textContent = 'Loading the index from OneDrive…';
  /** @type {any[]|null} */ let list = null;
  try { list = await call('importBlob', { blob: f }); } catch (err) { if (!viewer) throw err; }
  if (!list && viewer) {
    // A viewer can't rebuild the index, so say what to do instead.
    banner(`The shared index was made by a different version of DeskLamp and can't be read here. Ask the person who shared it to open DeskLamp once so it saves a new index, then choose the folder again.${manuals.size ? ' Meanwhile this PC shows the last index it loaded.' : ''}`);
    $('progress').textContent = '';
    return false;
  }
  banner('');
  if (list) {
    settings = (await call('init')).settings;
    manuals.clear();
    byId.clear();
    nextId = 1;
    list.forEach(remember);
    for (const path of files.keys()) if (!sourceIds().includes(sourceOf(path))) files.delete(path); // a folder removed on another PC
    await kvPut('syncedAt', f.lastModified);
  }
  showStatus();
  showChanges();
  refreshSoon(true);
  return true;
}

/** Saves the index to the OneDrive folder. */
async function pushIndex() {
  if (viewer || !(await granted(dataDir, 'readwrite'))) return;
  const blob = await call('exportBlob');
  try {
    const h = await /** @type {Folder} */ (dataDir).getFileHandle(DATA_FILE, { create: true });
    const w = await h.createWritable();
    await w.write(blob);
    await w.close();
    await kvPut('syncedAt', (await h.getFile()).lastModified);
  } catch (err) {
    // A folder that refuses to be saved to is read-only for this person.
    if (/** @type {any} */ (err)?.name !== 'NotAllowedError' && /** @type {any} */ (err)?.name !== 'NoModificationAllowedError') throw err;
    setViewer(true);
  }
}

// ---- Folder access ----
/**
 * Edge asks again for folder access each time a local page is opened. Rather than a separate
 * button press, each click or key press on a result asks for the next folder still waiting.
 */
/** @type {Set<Folder>} */ const declined = new Set();
async function askNext() {
  // Ask for every folder still waiting together, so one click covers all of them.
  /** @type {[Folder, 'read'|'readwrite', string|null][]} */
  const all = [...folders].filter(([id]) => sourceIds().includes(id)).map(([id, d]) => [d, 'read', id]);
  if (dataDir) all.unshift([dataDir, viewer ? 'read' : 'readwrite', null]);
  const waiting = [];
  for (const [d, mode, id] of all) {
    if (!declined.has(d) && !(await granted(d, mode))) waiting.push(d.requestPermission({ mode }).then((r) => /** @type {const} */ ([d, r, id])));
  }
  for (const [d, r, id] of await Promise.all(waiting)) {
    trail(`${id === null ? 'DeskLamp' : 'manuals'} folder access ${r}`);
    if (r !== 'granted' && id === null && !viewer && (await granted(d, 'read'))) { setViewer(true); await pullIndex(); } // saving not allowed: view only
    else if (r !== 'granted') declined.add(d);
    else if (id === null) await pullIndex();
    else connect(id);
  }
  await showAccess();
}

/** A folder inside `dir` whose name matches, if there is one. @param {Folder} dir @param {RegExp} re @returns {Promise<Folder|null>} */
async function findSub(dir, re) {
  try {
    for await (const [name, h] of /** @type {any} */ (dir).entries()) if (h.kind === 'directory' && re.test(name)) return h;
  } catch { /* no access yet */ }
  return null;
}

/** Shows the Allow button while a folder still needs permission. */
async function showAccess() {
  let waiting = !!dataDir && !(await granted(dataDir, viewer ? 'read' : 'readwrite'));
  for (const id of sourceIds()) { const d = folders.get(id); if (d && !(await granted(d, 'read'))) waiting = true; }
  $('reconnect').hidden = !waiting;
}

/**
 * Checks the folders that are allowed now for new, changed or deleted manuals, one after another.
 * @param {string} [only] just this source @returns {Promise<boolean>} whether any folder could be read
 */
async function connect(only) {
  await showAccess();
  if (viewer) return false; // the index is not rebuilt in viewer mode
  let any = false;
  for (const id of only === undefined ? sourceIds() : [only]) {
    const d = folders.get(id);
    if (!d || !(await granted(d, 'read'))) continue;
    any = true;
    $('progress').textContent = 'Checking for new or changed manuals…';
    await sync(await listFolder(d).then((l) => l.map((e) => ({ ...e, path: inSource(id, e.path) }))), [id]);
  }
  return any;
}

/** Remembers the folder handles for next time; skipped quietly where they can't be stored. */
const keepFolders = () => kvPut('folders', Object.fromEntries(folders));

/** Saves the list of folders and shares it with the other PCs. @param {string[]} ids */
async function setSources(ids) {
  settings = await call('setSources', { sources: ids });
  await pushIndex();
  showFolders();
}

/**
 * Uses a picked folder as a source: a new one, or the folder for a source that has a name but no
 * folder on this PC yet (for example one added on another PC). @param {Folder} h @param {string} [id]
 */
async function useFolder(h, id) {
  if (id === undefined) {
    for (const [k, f] of folders) if (await f.isSameEntry(h)) id = k;
  }
  if (id === undefined) {
    if (!settings.sources && !folders.size) id = ''; // the first folder, as in earlier versions
    else {
      const base = h.name.replace(/[:/\\]/g, '').trim() || 'Folder';
      let n = 1;
      while (sourceIds().includes(n > 1 ? `${base} ${n}` : base)) n++;
      id = n > 1 ? `${base} ${n}` : base;
    }
  }
  trail('manuals folder chosen');
  folders.set(id, h);
  await keepFolders();
  $('setup').hidden = true;
  if (!viewer && (!sourceIds().includes(id) || !settings.sources)) await setSources([...new Set([...sourceIds(), id])]);
  else showFolders();
  if (!dataDir && !viewer) { const d = await findSub(h, /desk\s*lamp/i); if (d) await useDataFolder(d); }
  await connect(id);
}

/** Takes a folder out of the list and drops its manuals from the index (the files themselves are untouched). @param {string} id */
async function removeSource(id) {
  trail('manuals folder removed');
  gen++; // stop reading
  reading = null;
  for (const m of [...manuals.values()]) {
    if (sourceOf(m.path) !== id) continue;
    await call('remove', { manual: m });
    manuals.delete(m.path);
    byId.delete(m.id);
  }
  for (const path of files.keys()) if (sourceOf(path) === id) files.delete(path);
  folders.delete(id);
  await keepFolders();
  await call('save');
  await setSources(sourceIds().filter((k) => k !== id));
  res = null;
  showStatus();
  refreshSoon(true);
}

/** @param {Folder} h */
async function useDataFolder(h) {
  trail('DeskLamp folder chosen');
  // Picked the folder that holds the DeskLamp folder: step into it.
  if (!h.name.match(/desk\s*lamp/i)) { const d = await findSub(h, /desk\s*lamp/i); if (d) h = d; }
  dataDir = h;
  const loading = pullIndex(true);
  $('data-done').hidden = false;
  await kvPut('dataDir', h);
  await loading;
  if (viewer) { $('setup').hidden = !!manuals.size; return; } // the manuals folders are asked for when a result is opened
  if (!folders.size) { const m = await findSub(h, /manuals/i); if (m) await useFolder(m); }
}

/** Whether changes are being noted in the changelog (not during the first read of a folder). */
let tracking = false;

/**
 * Brings the index up to date with the given folders: read new or changed manuals, drop deleted ones.
 * Manuals from other folders are left alone. @param {Entry[]} entries @param {string[]} [ids] the sources these files come from
 */
async function sync(entries, ids = sourceIds()) {
  if (viewer) return;
  await pulling; // a shared index being loaded may already cover these manuals
  const g = gen;
  for (const path of files.keys()) if (ids.includes(sourceOf(path))) files.delete(path);
  for (const e of entries) files.set(e.path, e);
  schedulePreview();
  let changed = false;
  trail(`checking ${entries.length} files in ${ids.length} manuals folder(s)`);
  tracking = manuals.size > 0; // the first full read is not a "change"
  for (const m of [...manuals.values()]) {
    if (ids.includes(sourceOf(m.path)) && !files.has(m.path)) {
      await call('remove', { manual: m, log: tracking });
      manuals.delete(m.path);
      byId.delete(m.id);
      changed = true;
    }
  }
  const todo = entries.filter((e) => {
    const m = manuals.get(e.path);
    return !m || m.size !== e.size || m.modified !== e.modified;
  }).sort((a, b) => a.size - b.size);
  if (g !== gen) return;
  await readAll(todo, g);
  if (g === gen && (changed || todo.length)) await pushIndex();
  if (g === gen) showChanges();
}

// ---- Reading PDFs ----
/** @param {Entry[]} todo @param {number} g */
async function readAll(todo, g) {
  if (!todo.length) { await call('save'); showStatus(); return; }
  const st = reading = { done: 0, total: todo.length, bytes: 0, totalBytes: todo.reduce((s, e) => s + e.size, 0), start: performance.now() };
  const readers = Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1));
  let next = 0;
  let saved = performance.now(), pushed = performance.now();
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
      if (performance.now() - pushed > 600000) { pushed = performance.now(); await pushIndex(); }
    }
    w.destroy();
  }));
  if (g !== gen) return;
  timed(`read ${todo.length} manuals`, performance.now() - st.start);
  trail(`finished reading ${todo.length} manuals`);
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
  /** @type {Diag} */
  const diag = m.diag = { empty: [], ts: 'file name', sz: [0, 0], pr: [0, 0], bm: 0, hd: 0, rv: 0 };
  /** @type {string[]} Page numbers printed alone ("7", "Page 7", "- 7 -"), per page. */
  const bare = [];
  let task = null;
  try {
    task = pdfjs.getDocument({ data: await (await e.file()).arrayBuffer(), worker: w, ...DOC_OPTS });
    const doc = await task.promise;
    const info = /** @type {any} */ (await doc.getMetadata().catch(() => null))?.info;
    const [marks, dropped] = await sectionsOf(doc);
    m.sections = marks;
    diag.jk = dropped;
    m.detected = !m.sections.length;
    diag.bm = m.sections.length;
    m.printed = [];
    for (let p = 1; p <= doc.numPages && g === gen; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const t = pageText(tc.items);
      if (p === 1) {
        const raw = titleOf(tc.items, info?.Title);
        m.title = cleanTitle(raw);
        if (m.title !== raw) diag.tr = 1;
        const hs = /** @type {any[]} */ (tc.items).filter((i) => i.str?.trim()).map((i) => Math.round(Math.hypot(i.transform[2], i.transform[3]))).sort((a, b) => a - b);
        diag.sz = [hs[Math.floor(hs.length / 10)] || 0, hs[hs.length - 1] || 0];
        const meta = typeof info?.Title === 'string' ? info.Title.trim().slice(0, 120) : '';
        diag.ts = !m.title ? 'file name' : m.title === meta ? 'metadata' : 'heading';
      }
      if (p <= 2 && !m.rev) {
        m.rev = revisionOf(t, e.name);
        if (m.rev && !diag.rl) diag.rl = edgeOf(t, /\b(?:rev|revision)\b|\b[A-Z0-9]{1,3}\s+\d+\s*\/\s*\d+/i) || 'x';
      }
      if (!diag.pp && /\b\d{1,4}\s*(?:of|\/)\s*\d{1,4}\b/i.test(t) && printedPage(t, doc.numPages)) diag.pp = edgeOf(t, /\b\d{1,4}\s*(?:of|\/)\s*\d{1,4}\b/i) || 'x';
      const of = printedPage(t, doc.numPages);
      m.printed.push(of);
      const alone = of ? '' : bareNumber(t) || edgeCount(t);
      bare.push(alone);
      if (alone && !diag.pp) diag.pp = edgeOf(t, BARE_PAGE) || 'x';
      if (m.detected && m.sections.length < 500) {
        const [found, junk] = headingsOf(tc.items);
        diag.jk = (diag.jk || 0) + junk;
        for (const [depth, title] of found) m.sections.push([p, depth, title]);
      }
      page.cleanup();
      if (t.trim().length < 20) { m.empty++; if (diag.empty.length < 40) diag.empty.push(p); }
      pages.push(t);
    }
  } catch (err) {
    m.error = /** @type {any} */ (err)?.name === 'PasswordException' ? 'password protected' : 'could not be read';
    diag.err = `${/** @type {any} */ (err)?.name || 'Error'}: ${String(/** @type {any} */ (err)?.message || '').slice(0, 100)}`;
  } finally {
    task?.destroy();
  }
  if (g !== gen) return;
  m.pages = pages.length;
  if (m.detected) { diag.hd = m.sections?.length || 0; diag.bm = 0; }
  diag.pr[0] = (m.printed || []).filter(Boolean).length;
  diag.rv = m.rev ? 1 : 0;
  if (!m.sections?.length) { delete m.sections; delete m.detected; }
  // Trust printed page numbers only when most pages show them with the same total.
  const totals = (m.printed || []).map((x) => x.split(' of ')[1]).filter(Boolean);
  const total = totals.sort((a, b) => totals.filter((t) => t === b).length - totals.filter((t) => t === a).length)[0];
  if (total && totals.filter((t) => t === total).length >= Math.max(2, m.pages / 2)) {
    m.printed = (m.printed || []).map((x) => (x.endsWith(` of ${total}`) ? x : ''));
    diag.pr[1] = 1;
  } else {
    // Numbers printed alone are trusted when they keep a steady offset from the PDF page: the most
    // common offset across the manual, or the offset of a neighbouring page (numbering may restart
    // per chapter, and cover and front matter may be unnumbered).
    const offsets = bare.map((x, i) => (x ? Number(x) - (i + 1) : NaN));
    const found = offsets.filter((o) => !Number.isNaN(o));
    const best = found.sort((a, b) => found.filter((o) => o === b).length - found.filter((o) => o === a).length)[0];
    const near = (/** @type {number} */ i) => {
      for (let d = 1; d <= 3; d++) if (offsets[i - d] === offsets[i] || offsets[i + d] === offsets[i]) return true;
      return false;
    };
    const fits = bare.map((x, i) => (x && (offsets[i] === best || near(i)) ? x : ''));
    if (fits.filter(Boolean).length >= Math.max(3, m.pages / 3)) {
      m.printed = fits;
      diag.pr[1] = 1;
      diag.pi = 1;
    } else delete m.printed;
  }
  const kept = stripRepeats(pages);
  diag.edge = edgePatterns(pages);
  diag.rm = pages.reduce((n, t, i) => n + t.split('\n').length - kept[i].split('\n').length, 0);
  await call('add', { manual: m, pages: kept, log: tracking });
  remember(m);
}

/**
 * A friendly name from the first page: the text set clearly larger than the rest (a heading),
 * skipping a short banner above it, else the PDF's own title if it looks like a real one,
 * else '' (the file name is used).
 * @param {any[]} items @param {unknown} meta
 */
function titleOf(items, meta) {
  const runs = items.filter((i) => i.str?.trim()).map((i) => ({ s: i.str.trim(), h: Math.round(Math.hypot(i.transform[2], i.transform[3])) }));
  const sizes = runs.map((r) => r.h).sort((a, b) => a - b);
  const typical = sizes[Math.floor(sizes.length / 10)] || 0; // body text: near the small end
  const groups = [...new Set(sizes)].filter((h) => h > typical * 1.25).sort((a, b) => b - a)
    .map((h) => runs.filter((r) => r.h === h).map((r) => r.s).join(' ').replace(/\s+/g, ' ').trim())
    .filter((t) => /\p{L}{2}/u.test(t) && !/^(confidential|restricted|proprietary)\b/i.test(t) && !NOT_TITLE.test(t));
  const words = (/** @type {string} */ t) => t.split(' ').length;
  const t = groups.length > 1 && words(groups[0]) <= 3 ? groups[1] : groups[0];
  if (t && t.length > 3) return t.slice(0, 120);
  const m = typeof meta === 'string' ? meta.trim() : '';
  return m.length > 3 && !/^(microsoft|untitled)|\.(docx?|pdf|xlsx?)$/i.test(m) && !NOT_TITLE.test(m) && !PATHLIKE.test(m) ? m.slice(0, 120) : '';
}

/** A revision or date field that the cover form puts on the same line as the title. */
const TITLE_FIELDS = /\s+(?:[-\u2013\u2014:|,]\s*)?(?:revision|rev\.?|issue|edition|date\s+of\s+(?:issue|revision)|revision\s+date|effective\s+date)\b.*$/i;

/** A title without trailing revision/date fields; '' when nothing meaningful is left. @param {string} t */
function cleanTitle(t) {
  const c = t.replace(TITLE_FIELDS, '').replace(/[\s\-\u2013\u2014:|,]+$/, '').trim();
  return /\p{L}{2}/u.test(c) && c.length > 3 ? c : '';
}

/** Words that head a page but do not name the manual. */
const NOT_TITLE = /^(?:(?:table\s+of\s+)?contents?|index|list\s+of\s+(?:figures|tables|effective\s+pages)|record\s+of\s+revisions?|revision\s+(?:history|record)|page\s+\d+)\s*$/i;
/** A file path left in the PDF's title by the program that made it. */
const PATHLIKE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~\/)|[\\/][^\\/]+\.\w{2,5}$/;

/**
 * The manual's bookmarks as [page, depth, title], in page order (up to 500), and how many
 * were dropped because they are not headings (a bare number, a bracketed label like "[NOTE]").
 * @param {any} doc @returns {Promise<[any[][], number]>}
 */
async function sectionsOf(doc) {
  /** @type {any[][]} */
  const out = [];
  let dropped = 0;
  /** @param {any[]} items @param {number} depth */
  const walk = async (items, depth) => {
    for (const it of items || []) {
      if (out.length >= 500) return;
      try {
        const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest;
        const ref = Array.isArray(dest) ? dest[0] : null;
        const page = ref === null ? 0 : typeof ref === 'number' ? ref + 1 : (await doc.getPageIndex(ref)) + 1;
        const title = String(it.title || '').trim().replace(/\s+/g, ' ');
        if (page && title) { if (junkHeading(title)) dropped++; else out.push([page, depth, title]); }
      } catch { /* bookmark without a usable page */ }
      if (depth < 3) await walk(it.items, depth + 1);
    }
  };
  await walk(await doc.getOutline().catch(() => null), 0);
  return [out.sort((a, b) => a[0] - b[0]), dropped];
}

/** A "heading" that is only a number or a bracketed label such as "[NOTE]". @param {string} t */
const junkHeading = (t) => /^[\d\s.()\-\u2013]*$/.test(t) || /^[[(][^\])]{1,30}[\])]:?$/.test(t) || !/\p{L}/u.test(t);

/** A page number or fraction at the very end of one of the first or last two lines ("CODE B 1/5", "Page 3 of 9"). @param {string} text */
function edgeCount(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of [...lines.slice(-2).reverse(), ...lines.slice(0, 2)]) {
    const m = l.match(/(?:\bpage\s*)?\b(\d{1,4})\s*(?:of|\/)\s*(\d{1,4})$/i);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= Number(m[2])) return String(Number(m[1]));
  }
  return '';
}

/**
 * Numbered headings on a page ("3.4 Removal") set larger than its body text, as [depth, title].
 * Used for manuals without bookmarks. A number set alone on its line ("3.") is joined with the
 * heading text on the next line; other numbers and bracketed labels are left out, and counted.
 * @param {any[]} items @returns {[[number, string][], number]}
 */
function headingsOf(items) {
  /** @type {Map<number, {h: number, t: string}>} */
  const lines = new Map();
  /** @type {Map<number, number>} */
  const chars = new Map();
  for (const it of items) {
    if (!it.str?.trim()) continue;
    const h = Math.round(Math.hypot(it.transform[2], it.transform[3]));
    chars.set(h, (chars.get(h) || 0) + it.str.length);
    const y = Math.round(it.transform[5] / 2);
    const l = lines.get(y) || { h: 0, t: '' };
    l.h = Math.max(l.h, h);
    l.t += `${l.t ? ' ' : ''}${it.str.trim()}`;
    lines.set(y, l);
  }
  const body = [...chars].sort((a, b) => b[1] - a[1])[0]?.[0] || 0;
  /** @type {[number, string][]} */
  const out = [];
  let junk = 0;
  const rows = [...lines].sort((a, b) => b[0] - a[0]).map((r) => r[1]).filter((l) => l.h >= body * 1.15);
  for (let i = 0; i < rows.length; i++) {
    let text = rows[i].t;
    if (/^\d{1,2}(?:\.\d{1,2}){0,3}\.?$/.test(text) && rows[i + 1]) text += ` ${rows[++i].t}`;
    const h = headingLine(text);
    if (h) out.push(h);
    else if (junkHeading(text)) junk++;
  }
  return [out, junk];
}

/**
 * Reads one line as a heading, as [depth, title]: "3.4 Removal", "3. Removal", or a keyword form
 * such as "Chapter 3: Removal", "Section 2 - Removal", "Appendix B Data". Else null.
 * @param {string} text @returns {[number, string] | null}
 */
function headingLine(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  const title = "(\\p{Lu}[\\p{L}\\p{N} ,&/()'-]{2,80})";
  const num = t.match(new RegExp(`^((\\d{1,2})(\\.\\d{1,2}){0,3})\\.?\\s+${title}$`, 'u'));
  if (num) return [num[1].split('.').length - 1, `${num[1]} ${num[4].trim()}`];
  const word = t.match(new RegExp(`^((?:chapter|section|part|appendix|annex)\\s+(?:\\d{1,2}|[A-Z]|[IVXL]{1,5}))\\s*[:.\\u2013\\u2014-]?\\s*${title}?$`, 'iu'));
  if (word) return [0, `${word[1]}${word[2] ? ` ${word[2].trim()}` : ''}`];
  return null;
}

/**
 * The revision, from the footer ("<document number> B 1/5") or a "Revision"/"Version" label.
 * @param {string} text @param {string} file
 */
function revisionOf(text, file) {
  const code = file.replace(/\.pdf$/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const foot = text.match(new RegExp(`${code}\\s+([A-Z0-9]{1,3})\\s+\\d+\\s*/\\s*\\d+`));
  // Values are capitals/digits only, so "revision is ..." in a sentence is not read as a revision.
  const value = '([A-Z]{1,2}\\d{0,2}|\\d{1,3}(?:\\.\\d{1,2})?)\\b';
  const rev = '(?:[Rr]ev(?:ision)?|REV(?:ISION)?)\\b\\.?';
  const label = text.match(new RegExp(`${rev}\\s*(?:[Nn]o\\.?|[Nn]umber|[Ll]evel|[Ll]etter)?\\s*[:.]?\\s*${value}`)) ||
    text.match(new RegExp(`\\b(?:[Vv]ersion|VERSION|[Ii]ssue|ISSUE|[Ee]dition|EDITION|[Aa]mendment|AMENDMENT)\\s*(?:[Nn]o\\.?|[Nn]umber)?\\s*[:.]?\\s*${value}`));
  return (foot?.[1] || label?.[1] || '').toUpperCase();
}

/**
 * The page number printed on the page ("3 of 10", "3/10"), if it fits the manual's length.
 * @param {string} text @param {number} pages
 */
function printedPage(text, pages) {
  const ends = `${text.slice(0, 300)}\n${text.slice(-400)}`;
  for (const m of ends.matchAll(/\b(?:page\s*)?(\d{1,4})\s*(?:of|\/)\s*(\d{1,4})\b/gi)) {
    const x = Number(m[1]), y = Number(m[2]);
    if (x >= 1 && x <= y && Math.abs(y - pages) <= Math.max(5, pages * 0.2)) return `${x} of ${y}`;
  }
  return '';
}

/** A line that is only a page number: "7", "Page 7", "- 7 -". */
const BARE_PAGE = /^[ \t]*(?:(?:page|pg\.?|p\.?)[ \t]*)?[-\u2013\u2014][ \t]*\d{1,4}[ \t]*[-\u2013\u2014]?[ \t]*$|^[ \t]*(?:(?:page|pg\.?|p\.?)[ \t]*)?\d{1,4}[ \t]*$/im;

/**
 * A page number printed alone on one of the first or last two lines of the page, else ''.
 * @param {string} text
 */
function bareNumber(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of [...lines.slice(-2).reverse(), ...lines.slice(0, 2)]) {
    const m = l.match(/^(?:(?:page|pg\.?|p\.?)\s*)?[-\u2013\u2014]?\s*(\d{1,4})\s*[-\u2013\u2014]?$/i);
    if (m && Number(m[1]) > 0) return String(Number(m[1]));
  }
  return '';
}

/**
 * Drops lines that repeat across many pages of one manual while sitting at the top or bottom of
 * the page: running headers, footers, banners and legal notices. Digits, case and punctuation are
 * ignored when comparing, so "page 3" and "page 4" count as the same line. The first 5 lines at
 * each edge qualify on their own; a longer wrapped notice is followed up to 15 lines in as long as
 * the lines stay repeated, and a line that is only a piece of a repeated notice (wrapped
 * differently on another page) goes too. Revision and page numbers are read from the full text
 * before this runs.
 * @param {string[]} pages @returns {string[]}
 */
function stripRepeats(pages) {
  const EDGE = 5, REACH = 15;
  const key = (/** @type {string} */ l) => l.toLowerCase().replace(/\d+/g, '#').replace(/[^\p{L}\p{N}#]/gu, '');
  const split = pages.map((t) => t.split('\n'));
  /** The line numbers from the top (dir 1) or bottom (dir -1) that are in reach, nearest first. */
  const reach = (/** @type {string[]} */ lines, /** @type {number} */ dir) => {
    const out = [];
    for (let i = dir > 0 ? 0 : lines.length - 1; i >= 0 && i < lines.length && out.length < REACH; i += dir) if (key(lines[i])) out.push(i);
    return out;
  };
  const zones = split.map((lines) => [reach(lines, 1), reach(lines, -1)]);
  /** @type {Map<string, number>} */
  const seen = new Map();
  split.forEach((lines, p) => {
    for (const k of new Set(zones[p].flat().map((i) => key(lines[i])))) seen.set(k, (seen.get(k) || 0) + 1);
  });
  const need = Math.max(2, Math.ceil(pages.length * 0.3));
  /** Walks one edge; returns the lines to drop. @param {string[]} lines @param {number[]} order @param {(k: string) => boolean} isRepeat */
  const walk = (lines, order, isRepeat) => {
    /** @type {number[]} */
    const out = [];
    let last = -3;
    for (let n = 0; n < order.length; n++) {
      if (n >= EDGE && n - last > 2) break;
      if (isRepeat(key(lines[order[n]]))) { out.push(order[n]); last = n; }
    }
    return out;
  };
  const exact = (/** @type {string} */ k) => (seen.get(k) || 0) >= need;
  // Pieces of repeated notices, to recognise the same notice wrapped differently on another page.
  const blobs = new Set();
  split.forEach((lines, p) => {
    for (const order of zones[p]) {
      const run = walk(lines, order, exact).sort((a, b) => a - b).map((i) => key(lines[i])).join('');
      if (run.length >= 12 && blobs.size < 20) blobs.add(run);
    }
  });
  const piece = (/** @type {string} */ k) => exact(k) || (k.length >= 12 && [...blobs].some((b) => b.includes(k)));
  return split.map((lines, p) => {
    const drop = new Set(zones[p].flatMap((order) => walk(lines, order, piece)));
    return lines.filter((_, i) => !drop.has(i)).join('\n');
  });
}

/** Page text, with spaces where the PDF leaves gaps and line breaks where lines end. @param {any[]} items */
function pageText(items) {
  let out = '';
  /** @type {any} */ let prev = null;
  for (const it of items) {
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
    const t0 = performance.now();
    const r = q.trim() ? await call('search', { q }) : null;
    if (r) { timed('search', performance.now() - t0); trail(`search, ${r.total} matching pages`); }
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

/** @param {HTMLElement} el @param {{h: string, hm: number[][], t: string, m: number[][]}|undefined} s */
function fillSnippet(el, s) {
  if (!s) { el.textContent = ''; return; }
  /** @param {HTMLElement} to @param {string} t @param {number[][]} m */
  const put = (to, t, m) => {
    let at = 0;
    for (const [a, b] of m) {
      to.append(t.slice(at, a));
      const mk = document.createElement('mark');
      mk.textContent = t.slice(a, b);
      to.append(mk);
      at = b;
    }
    to.append(t.slice(at));
  };
  if (s.h) {
    const h = document.createElement('strong');
    h.className = 'sh';
    put(h, s.h, s.hm);
    el.append(h);
  }
  const body = document.createElement('span');
  body.className = 'sb';
  put(body, s.t, s.m);
  el.append(body);
}

/** True when the results differ in match type, so the label tells them apart. */
function mixedTiers() {
  const hits = res?.hits;
  return !!hits && hits.some((x) => x.tier !== hits[0].tier);
}

/** @param {Hit} h */
function optEl(h) {
  const el = document.createElement('div');
  el.className = 'opt';
  el.setAttribute('role', 'option');
  el.id = `r${h.id}`;
  const pg = document.createElement('div');
  pg.className = 'pg';
  const m = byId.get(manualOf(h.id));
  const n = pageOf(h.id);
  const printed = m?.printed?.[n - 1];
  const section = sectionAt(m?.sections, n) && `${m?.detected ? '≈ ' : ''}${sectionAt(m?.sections, n)}`;
  pg.textContent = [`Page ${n}${printed ? ` (printed ${printed})` : ''}`, section, mixedTiers() ? ['', 'some words', 'all words', 'exact phrase'][h.tier] : ''].filter(Boolean).join(' · ');
  const sn = document.createElement('div');
  sn.className = 'sn';
  fillSnippet(sn, res?.snippets[h.id]);
  el.append(pg, sn);
  const i = opts.length;
  opts.push({ el, hit: h });
  el.onclick = () => { askNext(); select(i); $('q').focus(); };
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
    l.setAttribute('aria-hidden', 'true');
    l.textContent = label;
    g.append(l);
  }
  const h2 = document.createElement('h2');
  h2.setAttribute('aria-hidden', 'true'); // the group's aria-label carries the same text; a listbox may only hold options
  h2.textContent = m ? display(m) : 'Manual';
  if (m) {
    g.dataset.path = m.path;
    const s = document.createElement('small');
    const type = typeOf(m), rev = revOf(m);
    s.textContent = `  ${[shownPath(m.path).replace(/\.pdf$/i, ''), type && typeName(type), rev && `Rev ${rev}`].filter(Boolean).join(' · ')}`;
    h2.append(s);
  }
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
  if (!res?.hits.length) { selected = 0; $('types').replaceChildren(); showStatus(); preview(); return; }
  const hits = typeButtons(res.hits);
  /** @type {Map<number, Hit[]>} */
  const groups = new Map();
  for (const h of hits) {
    const id = manualOf(h.id);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)?.push(h);
  }
  const top = hits[0];
  const tg = groupEl(byId.get(manualOf(top.id)), 'Top Hit');
  tg.append(optEl(top));
  box.append(tg);
  /** @type {number[]} */
  const need = res.snippets[top.id] ? [] : [top.id];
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

/**
 * Buttons to narrow results to one document type, with how many manuals of each matched.
 * Returns the hits for the chosen type.
 * @param {Hit[]} hits
 */
function typeButtons(hits) {
  /** @type {Map<string, Set<number>>} */
  const types = new Map();
  for (const h of hits) {
    const m = byId.get(manualOf(h.id));
    const t = m ? typeOf(m) : '';
    if (!types.has(t)) types.set(t, new Set());
    types.get(t)?.add(manualOf(h.id));
  }
  if (!types.has(typeFilter)) typeFilter = '*';
  const bar = $('types');
  bar.replaceChildren();
  if (types.size > 1) {
    const all = new Set(hits.map((h) => manualOf(h.id))).size;
    for (const [t, n] of [['*', all], ...[...types].sort((a, b) => b[1].size - a[1].size).map(([t, ms]) => [t, ms.size])]) {
      const b = document.createElement('button');
      b.textContent = `${t === '*' ? 'All' : t ? typeName(String(t)) : 'Other'} ${n}`;
      b.setAttribute('aria-pressed', String(t === typeFilter));
      b.dataset.type = String(t);
      b.onclick = () => { typeFilter = String(t); render(); $('q').focus(); };
      bar.append(b);
    }
  }
  return typeFilter === '*' ? hits : hits.filter((h) => { const m = byId.get(manualOf(h.id)); return (m ? typeOf(m) : '') === typeFilter; });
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
  trail('open result in a new tab');
  const f = await fileOf(m);
  if (!f) return;
  const url = URL.createObjectURL(f);
  window.open(`${url}#page=${pageOf(h.id)}`, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 300000);
  call('opened', { manualId: m.id });
}

/** Lets you correct a manual's name, revision and type; empty fields go back to automatic. @param {Hit} h */
function rename(h) {
  trail('edit details');
  const m = byId.get(manualOf(h.id));
  if (!m) return;
  const d = $('edit');
  const f = fixOf(m);
  $('edit-file').textContent = m.path;
  $('edit-title').value = f.title || '';
  $('edit-title').placeholder = m.title || m.name.replace(/\.pdf$/i, '');
  $('edit-rev').value = f.rev || '';
  $('edit-rev').placeholder = m.rev || 'none found';
  $('edit-type').value = f.type || '';
  $('edit-type').placeholder = autoType(m) || 'none found';
  const code = typeOf(m);
  $('edit-typename-wrap').hidden = !code;
  $('edit-typename-code').textContent = code;
  $('edit-typename').value = settings.typeNames[code] || '';
  d.returnValue = '';
  d.onclose = async () => {
    if (d.returnValue !== 'save') return;
    const fix = { title: $('edit-title').value.trim(), rev: $('edit-rev').value.trim(), type: $('edit-type').value.trim().toUpperCase() };
    const type = { code: fix.type || autoType(m), name: $('edit-typename').value.trim() };
    settings = await call('fix', { manual: m, fix, typeName: type });
    render(h.id);
    pushIndex();
  };
  d.showModal();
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
  if (!viewer) {
    const rb = document.createElement('button');
    rb.textContent = 'Edit details';
    rb.title = 'Correct the name, revision or type (F2)';
    rb.onclick = () => rename(h);
    $('pv-head').append(rb);
  }
  const e = files.get(m.path);
  const src = sourceOf(m.path), root = folders.get(src);
  // A viewer has no list of files, so a manual is found by its path in a folder that is already allowed.
  const readable = !!e || (viewer && !!root && (await granted(root, 'read')));
  if (my !== pvSeq) return;
  if (!readable) {
    if (root) showNote(`${display(m)}, page ${pageOf(h.id)}. Reconnect the folder to see the page.`, async () => { await fileOf(m); schedulePreview(); }, 'Reconnect');
    else if (viewer) showNote(`${display(m)}, page ${pageOf(h.id)}. Choose the folder "${sourceLabel(src)}" on this PC to see the page.`, async () => { await chooseFolder(src); schedulePreview(); }, 'Choose folder');
    canvas.hidden = markCanvas.hidden = true;
    return;
  }
  try {
    if (pv?.path !== m.path) {
      pv?.task.destroy();
      pv = null;
      pvWorker ??= newPdfWorker();
      const file = await (e ? e.file() : fileOf(m, false));
      if (!file) throw new Error('manual not found');
      const task = pdfjs.getDocument({ data: await file.arrayBuffer(), worker: pvWorker, ...DOC_OPTS });
      pv = { path: m.path, task, doc: await task.promise };
    }
    if (my !== pvSeq) return;
    const page = await pv.doc.getPage(pageOf(h.id));
    const width = $('pv-body').clientWidth - 12;
    const vp = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
    const dpr = window.devicePixelRatio || 1;
    renderTask?.cancel();
    // Draw off-screen, then swap in at once, so a half-drawn (blank white) page is never visible.
    const buf = document.createElement('canvas');
    buf.width = Math.floor(vp.width * dpr);
    buf.height = Math.floor(vp.height * dpr);
    const t0 = performance.now();
    renderTask = page.render({ canvas: buf, viewport: vp, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
    await renderTask.promise;
    if (my !== pvSeq) return;
    timed('page preview', performance.now() - t0);
    for (const c of [canvas, markCanvas]) {
      c.width = buf.width;
      c.height = buf.height;
      c.style.width = `${vp.width}px`;
      c.style.height = `${vp.height}px`;
    }
    canvas.getContext('2d').drawImage(buf, 0, 0);
    canvas.hidden = markCanvas.hidden = false;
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

// ---- Folders dialog ----
/** Lists the manuals folders with what each needs on this PC. */
async function showFolders() {
  const ul = $('folders-list');
  const rows = [];
  for (const id of sourceIds()) {
    const d = folders.get(id);
    const n = [...manuals.values()].filter((m) => sourceOf(m.path) === id).length;
    const ok = d ? await granted(d, 'read') : false;
    const li = document.createElement('li');
    const name = document.createElement('b');
    name.textContent = sourceLabel(id);
    const info = document.createElement('span');
    info.className = 'hint';
    info.textContent = `${n.toLocaleString()} manuals · ${d ? (ok ? 'Connected' : 'Allow access to read it') : 'Choose this folder on this PC'}`;
    const text = document.createElement('div');
    text.append(name, info);
    const act = document.createElement('div');
    const choose = document.createElement('button');
    choose.type = 'button';
    choose.textContent = d ? (ok ? 'Change folder' : 'Allow access') : 'Choose folder';
    if (d && !ok) choose.classList.add('accent');
    choose.setAttribute('aria-label', `${choose.textContent}: ${sourceLabel(id)}`);
    choose.onclick = async () => {
      if (d && !ok) { declined.delete(d); await askNext(); showFolders(); return; }
      await chooseFolder(id);
    };
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = 'Remove';
    rm.setAttribute('aria-label', `Remove ${sourceLabel(id)}`);
    // Removing drops the folder's manuals from the index for every PC, so it takes a second press.
    rm.onclick = () => {
      if (rm.dataset.sure) { removeSource(id); return; }
      rm.dataset.sure = '1';
      rm.textContent = `Remove ${n} manuals from the index?`;
      rm.setAttribute('aria-label', rm.textContent);
      rm.onblur = () => { delete rm.dataset.sure; rm.textContent = 'Remove'; rm.setAttribute('aria-label', `Remove ${sourceLabel(id)}`); };
    };
    act.append(choose);
    if (!viewer) act.append(rm); // the list is shared, so only the owner of the DeskLamp folder changes it
    li.append(text, act);
    rows.push(li);
  }
  ul.replaceChildren(...rows);
  $('folders-empty').hidden = rows.length > 0;
  if (viewer) $('change').textContent = 'Connect manuals';
  else $('change').textContent = sourceIds().length > 1 ? `Manuals folders (${sourceIds().length})` : 'Manuals folders';
}
$('change').onclick = () => { showFolders(); $('folders').showModal(); };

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
    li.textContent = `${m.path}: ${m.error || problemNote(m)}`;
    return li;
  }));
}

// ---- What changed ----
const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const DAY = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const arrow = (/** @type {any[]} */ ab, /** @type {(x: any) => string} */ f = String) => (ab[0] === ab[1] ? f(ab[1]) : `${f(ab[0])} → ${f(ab[1])}`);
const kb = (/** @type {number} */ n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** @param {any} c one changelog entry, as plain text lines */
function changeLines(c) {
  const head = `${c.kind === 'added' ? 'Added' : c.kind === 'removed' ? 'Removed' : 'Updated'}: ${c.title ? `${c.title} (${c.name})` : c.name}`;
  const out = [head];
  if (c.error) out.push(`Could not be read: ${c.error}`);
  if (c.rev) out.push(`Revision: ${c.rev.map((/** @type {string} */ r) => r || 'none').join(' → ')}`);
  if (c.kind === 'changed') {
    out.push(`Pages: ${arrow(c.pages)}`);
    if (c.changed) out.push(c.changed.length || c.gone ? `Text changed on ${c.changed.length ? `page${c.changed.length > 1 ? 's' : ''} ${c.changed.join(', ')}${c.changed.length >= 40 ? '…' : ''}` : 'no current pages'}${c.gone ? `; ${c.gone} old page${c.gone > 1 ? 's' : ''} gone` : ''}` : 'No page text changed');
    out.push(`File: ${arrow(c.size, kb)}, saved ${DAY.format(c.modified[1])}`);
  } else {
    const i = c.kind === 'added' ? 1 : 0;
    out.push(`${c.pages[i]} pages, ${kb(c.size[i])}, saved ${DAY.format(c.modified[i])}`);
  }
  return out;
}

/** Fills the "What changed" list, newest first, and shows its button when there is something to show. */
async function showChanges() {
  /** @type {any[]} */
  const list = await call('changes');
  $('changes-open').hidden = !list.length;
  $('changes-open').textContent = `What changed (${list.length})`;
  $('changes-list').replaceChildren(...[...list].reverse().map((c) => {
    const li = document.createElement('li');
    const [head, ...rest] = changeLines(c);
    const b = document.createElement('b');
    b.textContent = head;
    const when = document.createElement('small');
    when.textContent = WHEN.format(c.at);
    li.append(b, ' ', when, ...rest.flatMap((l) => [document.createElement('br'), l]));
    return li;
  }));
  $('changes-copy').onclick = () => navigator.clipboard.writeText([...list].reverse().map((c) => `${WHEN.format(c.at)}\n${changeLines(c).join('\n')}`).join('\n\n'));
}
$('changes-open').onclick = () => $('changes').showModal();

/** Most problem lines listed in the support report; the rest are only counted. */
const MAX_PROBLEMS = 12;

/** Page numbers listed per manual with empty pages. */
const MAX_EMPTY_PAGES = 8;

/** The manuals with a problem (unreadable, or with pages that have no text), by name. */
/**
 * What to tell the person about a manual with empty pages. A manual with (almost) no text is
 * a scan: it cannot be searched without text recognition, so it is called out as such.
 * @param {Manual} m
 */
function problemNote(m) {
  if (m.pages && m.empty >= m.pages * 0.9) return 'no searchable text (scanned images); search cannot find anything in it';
  if (m.pages && m.empty >= m.pages * 0.5) return `${m.empty} of ${m.pages} pages have no searchable text (mostly scanned)`;
  return `${m.empty} of ${m.pages} pages have no text`;
}

function problemManuals() {
  return [...manuals.values()].filter((m) => m.error || m.empty).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The manuals with a problem, as masked text. Manuals that differ only by name and size are listed once with a count.
 * File names are reduced to their shape (A letter, 9 digit).
 */
function problemLines() {
  /** @type {Map<string, Manual[]>} */
  const groups = new Map();
  const detail = (/** @type {Manual} */ m) => {
    const d = m.diag;
    const pages = d ? d.empty.slice(0, MAX_EMPTY_PAGES) : [];
    const scan = m.pages && m.empty >= m.pages * 0.5 ? (m.empty >= m.pages * 0.9 ? 'no searchable text | ' : 'mostly scanned | ') : '';
    const empty = m.empty ? `${scan}empty ${m.empty}/${m.pages}${d ? ` [${pages.join(',')}${m.empty > pages.length ? ',…' : ''}]` : ''}` : '';
    return [
      m.error ? `ERROR ${m.error}${d?.err ? ` (${maskMessage(d.err)})` : ''}` : '', empty,
      d ? `bm ${d.bm} hd ${d.hd} title ${d.ts}${d.tr ? ' (revision text removed)' : ''} size ${d.sz.join('/')} printed ${d.pr[0]}${d.pr[1] ? ' trusted' : ''} rev ${d.rv ? 'yes' : 'no'}` : 'no details (reindex to add)',
    ].filter(Boolean).join(' | ');
  };
  for (const m of problemManuals()) {
    const k = detail(m);
    groups.set(k, [...(groups.get(k) || []), m]);
  }
  const rows = [...groups].sort((a, b) => b[1].length - a[1].length);
  const lines = rows.slice(0, MAX_PROBLEMS).map(([k, g]) => (g.length > 1
    ? `${g.length} × ${k}`
    : `${maskName(g[0].name)} (${(g[0].size / 1048576).toFixed(1)} MB) | ${k}`));
  const rest = rows.slice(MAX_PROBLEMS).reduce((n, [, g]) => n + g.length, 0);
  if (rest) lines.push(`…and ${rest} more with problems`);
  return lines;
}

/** What was fixed or worked around while reading, as counts (no names). */
function correctionLines() {
  const all = [...manuals.values()].filter((m) => !m.error && m.diag);
  const count = (/** @type {(m: Manual) => boolean} */ f) => all.filter(f).length;
  const scans = count((m) => m.pages > 0 && m.empty >= m.pages * 0.9);
  return [
    ['titles replaced by the file name (no usable title found)', count((m) => m.diag?.ts === 'file name')],
    ['titles with revision or date text removed', count((m) => !!m.diag?.tr)],
    ['manuals where non-heading bookmarks or lines (bare numbers, bracketed labels) were dropped', count((m) => !!m.diag?.jk)],
    ['manuals whose printed page numbers were inferred from a steady offset', count((m) => !!m.diag?.pi)],
    ['manuals with printed page numbers not trusted (PDF page shown only)', count((m) => !m.diag?.pr[1])],
    ['manuals with no searchable text (scanned, flagged in the list)', scans],
  ].filter(([, n]) => n).map(([k, n]) => `${k}: ${n}`);
}

/** Counts of how the library was read, for the summary. */
function libraryCounts() {
  const all = [...manuals.values()];
  const count = (/** @type {(m: Manual) => boolean} */ f) => all.filter(f).length;
  const unanalysed = count((m) => !m.diag);
  return `bookmarks ${count((m) => !!m.diag?.bm)}, detected headings ${count((m) => !!m.diag?.hd)}, neither ${count((m) => !!m.diag && !m.diag.bm && !m.diag.hd)}; ` +
    `titles from heading ${count((m) => m.diag?.ts === 'heading')}, metadata ${count((m) => m.diag?.ts === 'metadata')}, file name ${count((m) => m.diag?.ts === 'file name')}; ` +
    `trusted page numbers ${count((m) => !!m.diag?.pr[1])}, revision found ${count((m) => !!m.diag?.rv)}` +
    (unanalysed ? `; ${unanalysed} not yet analysed (reindex)` : '');
}

/** Puts text on the clipboard. @param {string} text */
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

/** The most common values with counts, "a ×3; b ×2". @param {Iterable<string>} values @param {number} n */
function common(values, n = 5) {
  /** @type {Map<string, number>} */
  const c = new Map();
  for (const v of values) if (v) c.set(v, (c.get(v) || 0) + 1);
  return [...c].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ×${v}`).join('; ') || 'none';
}

/** Document types with fewer manuals than this are merged into one "Other" group in the profile (as are all but the biggest few types). */
const MIN_TYPE_SIZE = 5;

/** Most document types profiled on their own; the rest join "Other". */
const MAX_TYPES = 3;

/** How many patterns are listed per category in the profile. */
const TOP_PATTERNS = 3;

/**
 * How the library is laid out, per document type, with every word masked ([Word], [CODE], [n]).
 * Safe to paste into a chat: no real text, names or codes. Document types come from the file names.
 * @returns {string[]}
 */
function profileLines() {
  const all = [...manuals.values()].filter((m) => !m.error);
  if (!all.length) return ['no manuals yet'];
  const pct = (/** @type {number} */ n, /** @type {number} */ of) => `${of ? Math.round((100 * n) / of) : 0}%`;
  const place = (/** @type {string|undefined} */ p) => ({ t: 'top', b: 'bottom', x: 'elsewhere' })[p || ''] || '';
  /** @type {Map<string, Manual[]>} */
  const byType = new Map();
  for (const m of all) {
    const k = autoType(m) || '(no type code)';
    byType.set(k, [...(byType.get(k) || []), m]);
  }
  const sorted = [...byType.values()].sort((a, b) => b.length - a.length);
  const big = sorted.filter((g) => g.length >= MIN_TYPE_SIZE).slice(0, MAX_TYPES);
  const other = sorted.filter((g) => !big.includes(g)).flat();
  /** @type {[string, Manual[]][]} */
  const groups = big.map((g, i) => [`Type ${i + 1}`, g]);
  if (other.length) groups.push(['Other (remaining types)', other]);
  const lines = [
    'Words, names and codes are replaced by placeholders: [n] number, [CODE] letters+digits, [LETTER] one capital, [CAPS] [Word] [Words] words. Types are numbered by size.',
  ];
  for (const [label, g] of groups) {
    const an = g.filter((m) => m.diag?.edge);
    const pages = g.reduce((s, m) => s + m.pages, 0);
    const empty = g.reduce((s, m) => s + m.empty, 0);
    const scanned = g.filter((m) => m.pages && m.empty / m.pages >= 0.5).length;
    const ratios = an.map((m) => (m.diag?.sz[0] ? (m.diag.sz[1] / m.diag.sz[0]).toFixed(1) : '0'));
    const heads = g.flatMap((m) => (m.sections || []).slice(0, 200).map((x) => `d${x[1]} ${maskLine(String(x[2]))}`));
    const rm = an.length ? (an.reduce((s, m) => s + (m.diag?.rm || 0), 0) / Math.max(1, an.reduce((s, m) => s + m.pages, 0))).toFixed(1) : '0';
    const rows = [
      ['', `bookmarks ${pct(g.filter((m) => m.diag?.bm).length, g.length)}, detected headings ${pct(g.filter((m) => m.diag?.hd).length, g.length)}, ` +
        `neither ${pct(g.filter((m) => m.diag && !m.diag.bm && !m.diag.hd).length, g.length)}; empty pages ${pct(empty, pages)}${scanned ? `, mostly-empty (scanned?) ${scanned}` : ''}`],
      ['title source', common(an.map((m) => m.diag?.ts || ''), TOP_PATTERNS)],
      ['title patterns', common(g.map((m) => maskLine(m.title)), TOP_PATTERNS)],
      ['page-1 largest/body size', common(ratios, TOP_PATTERNS)],
      ['heading patterns', common(heads, TOP_PATTERNS)],
      ['header', common(an.flatMap((m) => (m.diag?.edge?.h || []).map((x) => x[0])), TOP_PATTERNS)],
      ['footer', common(an.flatMap((m) => (m.diag?.edge?.f || []).map((x) => x[0])), TOP_PATTERNS)],
      ['revision', `${pct(an.filter((m) => m.diag?.rv).length, an.length)}, ${common(an.map((m) => place(m.diag?.rl)), 2)}`],
      ['printed page numbers', `${pct(an.filter((m) => m.diag?.pp).length, an.length)}, ${common(an.map((m) => place(m.diag?.pp)), 2)}, trusted ${pct(an.filter((m) => m.diag?.pr[1]).length, an.length)}`],
      ['repeated lines removed per page', rm],
    ];
    lines.push(
      `== ${label}: ${g.length} manuals, ${pages} pages, file-name shape ${common(g.map((m) => maskName(m.name)), 2)}`,
      ...rows.filter(([, v]) => v !== 'none' && v !== '0').map(([k, v]) => (k ? `${k}: ${v}` : v)),
    );
  }
  return lines;
}

/** The state of this PC's setup and index, for the support report. */
async function stateLines() {
  const perm = async (/** @type {Folder|null} */ d, /** @type {'read'|'readwrite'} */ mode) => (d ? await d.queryPermission({ mode }) : 'not chosen');
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const mb = (/** @type {number|undefined} */ n) => (n === undefined ? '?' : `${(n / 1048576).toFixed(0)} MB`);
  const all = [...manuals.values()];
  const probs = problemManuals();
  const unreadable = all.filter((m) => m.error).length;
  const dataPerm = await perm(dataDir, viewer ? 'read' : 'readwrite');
  // Folder names are masked: only counts and permissions are reported.
  const states = [];
  for (const id of sourceIds()) states.push(folders.has(id) ? await perm(folders.get(id) || null, 'read') : 'not chosen on this PC');
  const folderState = `${states.length} manuals folder(s): ${states.join(', ')}${!folders.size && files.size ? ' (picked the older way, asks every visit)' : ''}; ` +
    `DeskLamp folder ${dataDir ? 'chosen' : 'not chosen'}, permission ${dataPerm}${viewer ? ', read-only (viewer mode)' : ''}`;
  return [
    `${all.length} manuals, ${all.reduce((s, m) => s + m.pages, 0)} pages (${files.size} files seen in folder); ${probs.length} with problems, ${unreadable} unreadable; ` +
      `${consoleLog.length} errors or warnings; ${reading ? `reading now ${reading.done} of ${reading.total}` : 'not reading'}`,
    folderState,
    `index format ${indexFormat}, this PC's storage used ${mb(est?.usage)} of ${mb(est?.quota)}`,
    libraryCounts(),
  ];
}

/** Everything worth pasting when something looks wrong: no document text, file names or search words. */
async function supportReport() {
  trail('copy support report');
  /** Sections with nothing to show are left out. @param {string} title @param {string[]} lines */
  const section = (title, lines) => (lines.length ? ['', `== ${title}`, ...lines] : []);
  const probs = problemLines();
  return [
    `DeskLamp support report ${new Date().toISOString().slice(0, 10)}`,
    'Document text, file names and search words are replaced by placeholders; error type names are kept. Nothing is sent anywhere.',
    ...section('Summary', await stateLines()),
    ...section('Debug info', [`version ${$('version').textContent}`, ...environmentLines()]),
    ...section('Timings', timingLines().filter((l) => l !== 'none yet')),
    ...section(`Errors and warnings (${consoleLog.length}, newest last)`, consoleLog.length ? consoleLines() : []),
    ...section('Recent actions', trailLines().filter((l) => l !== 'none').slice(-RECENT_ACTIONS)),
    ...section('Corrected automatically', correctionLines()),
    ...section(`Problems (${problemManuals().length})`, probs),
    ...section('Library profile', profileLines()),
  ].join('\n');
}

/** Most recent actions listed in the support report. */
const RECENT_ACTIONS = 8;

/** File the support report is saved to in the DeskLamp folder; each save replaces the last. */
const REPORT_FILE = 'desklamp-support-report.txt';

/** Saves the report to the DeskLamp folder, or copies it when that folder is not available. @param {string} text */
async function saveReport(text) {
  if (viewer || !(await granted(dataDir, 'readwrite'))) return false;
  try {
    const w = await (await /** @type {Folder} */ (dataDir).getFileHandle(REPORT_FILE, { create: true })).createWritable();
    await w.write(text);
    await w.close();
    return true;
  } catch { return false; }
}

$('copy-support').onclick = async () => {
  const b = $('copy-support');
  const text = await supportReport();
  const saved = await saveReport(text);
  if (!saved) await copyText(text);
  b.textContent = saved ? `Saved ${REPORT_FILE}` : 'Copied (DeskLamp folder not available)';
  setTimeout(() => { b.textContent = reportLabel(); }, 4000);
};

async function resetAll() {
  gen++;
  reading = null;
  await call('reset');
  manuals.clear();
  byId.clear();
  nextId = 1;
  res = null;
  showChanges();
  render();
}

// ---- Events ----
let typingTimer = 0;
// Wait a moment after the last key so a fast typist triggers one search, not one per letter.
$('q').addEventListener('input', () => {
  clearTimeout(typingTimer);
  typingTimer = window.setTimeout(() => runSearch(), 60);
});
$('q').addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
  const o = opts[selected];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    askNext();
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
    if (m) navigator.clipboard.writeText(`${display(m)} (${m.name.replace(/\.pdf$/i, '')}), page ${pageOf(o.hit.id)}`);
  } else if (e.key === 'F2' && o?.hit && !viewer) {
    e.preventDefault();
    rename(o.hit);
  }
});
$('pick').onclick = $('add-folder').onclick = async () => {
  try { await useFolder(await /** @type {any} */ (window).showDirectoryPicker({ id: 'manuals', mode: 'read', startIn: dataDir || 'documents' })); } catch { /* cancelled */ }
};
for (const id of ['pick-old', 'recheck']) {
  $(id).onchange = () => {
    $('setup').hidden = true;
    $('recheck-wrap').hidden = false;
    const first = sourceIds()[0] ?? '';
    sync(listPicked($(id).files, first), [first]);
  };
}
$('pick-data').onclick = $('data').onclick = async () => {
  try { await useDataFolder(await /** @type {any} */ (window).showDirectoryPicker({ id: 'desklamp', mode: 'readwrite', startIn: dataDir || [...folders.values()][0] || 'documents' })); } catch { /* cancelled */ }
};
$('reconnect').onclick = askNext;
$('reindex').onclick = async () => {
  trail('reindex');
  const entries = [...files.values()];
  await resetAll();
  if (await connect()) return;
  if (entries.length) sync(entries, [...new Set(entries.map((e) => sourceOf(e.path)))]);
  else $('setup').hidden = false;
};
addEventListener('resize', schedulePreview);

// ---- Start ----
const initStart = performance.now();
const init = await call('init');
timed('index load from this PC', performance.now() - initStart);

indexFormat = init.format;
settings = init.settings; // init clears saved data first if an older, incompatible release made it
for (const m of await tx(db, 'manuals', 'readonly', (t) => t.objectStore('manuals').getAll())) remember(m);
showChanges();
folders = new Map(Object.entries((await kvGet('folders')) || ((await kvGet('folder')) ? { '': await kvGet('folder') } : {})));
dataDir = (await kvGet('dataDir')) || null;
viewer = !!(await kvGet('viewer'));
if (!('showDirectoryPicker' in window)) {
  for (const id of ['pick-data', 'pick', 'change', 'data']) $(id).hidden = true;
}
if (!folders.size && !manuals.size && !files.size) $('setup').hidden = false;
else if (!folders.size && !viewer) $('recheck-wrap').hidden = false;
$('data-done').hidden = !dataDir;
applyViewer();
await showAccess();
showStatus();
$('q').focus();
timed('startup until ready', performance.now());
trail('page ready');
if ($('q').value.trim()) runSearch(); // typed before the page was ready
await pullIndex();
connect();
