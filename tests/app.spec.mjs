import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { MANUALS, makePdf, writeManuals } from './fixtures.mjs';

const PAGE = pathToFileURL(join(import.meta.dirname, '..', 'dist', 'DeskLamp.html')).href;
const READABLE = Object.keys(MANUALS).length;

/** @param {string} text */
function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    if (!line.trim()) continue;
    const cells = [];
    let cell = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') { cells.push(cell); cell = ''; } else cell += c;
    }
    cells.push(cell);
    rows.push({ search: cells[0], manual: cells[1], page: cells[2] ? Number(cells[2]) : 0 }); // blank page: any page
  }
  return rows;
}

let dir = '';
test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'manuals-'));
  writeManuals(join(dir, 'Manuals'));
});
test.afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Stands in for DeskLamp's OneDrive folder: files live in memory, and saved files are copied to
 * window.saved (base64) so a test can hand them to a second "PC".
 * @param {Record<string, string>} seed base64 files already in the folder
 */
function fakeDataFolder(seed) {
  const files = new Map(Object.entries(seed).map(([k, b]) => [k, { blob: new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))]), t: 1 }]));
  window.saved = {};
  const dir = {
    kind: 'directory', name: 'DeskLamp',
    queryPermission: async () => 'granted', requestPermission: async () => 'granted', isSameEntry: async (o) => o === dir,
    getFileHandle: async (name, o = {}) => {
      if (!files.has(name) && !o.create) throw new DOMException('missing', 'NotFoundError');
      return {
        kind: 'file', name,
        getFile: async () => new File([files.get(name)?.blob ?? ''], name, { lastModified: files.get(name)?.t ?? 0 }),
        createWritable: async () => {
          // window.readOnlyData stands in for a folder shared with you without edit rights.
          if (window.readOnlyData) throw new DOMException('read only', 'NotAllowedError');
          const parts = [];
          return {
            abort: async () => {},
            write: async (d) => { parts.push(d); },
            close: async () => {
              const blob = new Blob(parts);
              files.set(name, { blob, t: Date.now() });
              const r = new FileReader();
              r.onload = () => { window.saved[name] = String(r.result).split(',')[1]; };
              r.readAsDataURL(blob);
            },
          };
        },
      };
    },
  };
  window.showDirectoryPicker = async () => dir;
}

/**
 * Opens the page and reads the manuals with the older folder picker (automated browsers can't
 * answer the newer one). With data, DeskLamp's folder is a stand-in seeded with those files.
 * @param {import('@playwright/test').Page} page @param {string} [folder] @param {Record<string, string>} [data]
 */
async function ready(page, folder = join(dir, 'Manuals'), data = undefined) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  if (data) await page.addInitScript(fakeDataFolder, data);
  await page.addInitScript((keepPicker) => {
    if (!keepPicker) {
      delete Object.getPrototypeOf(window).showDirectoryPicker;
      delete window.showDirectoryPicker;
    }
    window.copied = [];
    navigator.clipboard.writeText = async (t) => { window.copied.push(t); };
    // Record what gets opened: the test browser has no PDF viewer, so the new tab itself may stay blank.
    window.opened = [];
    const open = window.open.bind(window);
    window.open = (url, ...rest) => { window.opened.push(String(url)); return open(url, ...rest); };
    window.progress = [];
    new MutationObserver(() => window.progress.push(document.querySelector('#progress')?.textContent)).observe(document, { subtree: true, childList: true, characterData: true });
  }, !!data);
  await page.goto(PAGE);
  await expect(page.locator('#setup')).toBeVisible();
  if (data) {
    await page.locator('#pick-data').click();
    await expect(page.locator('#data-done')).toBeVisible();
  }
  await page.locator('#pick-old').setInputFiles(folder);
  await expect(page.locator('#setup')).toBeHidden();
  await expect(page.locator('#count')).toContainText(`${READABLE} manuals`, { timeout: 30000 });
  await expect(page.locator('#progress')).toBeEmpty();
  return errors;
}

/** @param {import('@playwright/test').Page} page @param {string} q */
async function search(page, q) {
  await page.locator('#q').fill(q);
  await expect(page.locator('#results')).toHaveAttribute('data-q', q);
}

const topHit = (page) => page.evaluate(() => {
  const g = document.querySelector('#results .top');
  return g ? `${g.dataset.path} p${g.querySelector('.pg')?.textContent?.match(/Page (\d+)/)?.[1]}` : 'no results';
});

test('every test search finds the expected page first', async ({ page }) => {
  const errors = await ready(page);
  const rows = parseCsv(readFileSync(join(import.meta.dirname, 'searches.csv'), 'utf8'));
  expect(rows.length).toBeGreaterThan(10);
  for (const r of rows) {
    await search(page, r.search);
    const got = await topHit(page);
    expect.soft(r.page ? got : got.replace(/ p\d+$/, ' p0'), `search: ${r.search}`).toBe(`${r.manual} p${r.page}`);
  }
  expect(errors).toEqual([]);
});

test('running headers and footers are not indexed, but real content is', async ({ page }) => {
  await ready(page);
  for (const q of ['uncontrolled when printed', 'property of example corporation']) {
    await search(page, q);
    expect(await topHit(page), q).not.toContain('Pump Servicing');
  }
  await search(page, 'manifold bolts');
  expect(await topHit(page)).toBe('Pump Servicing.pdf p3');
});

test('snippets show the heading above the match and keep line breaks, without footer text', async ({ page }) => {
  await ready(page);
  await search(page, 'widget cover screws');
  const hit = page.locator('#results .top .opt');
  await expect(hit.locator('.sh')).toHaveText('11.1 Widget Replacement');
  await expect(hit.locator('.sb')).toContainText('Remove the widget cover screws.');
  const text = await hit.locator('.sn').innerText();
  expect(text).not.toMatch(/strictly prohibited|authorisation/i);
  expect(await hit.locator('.sb').innerText()).toContain('\n');
});

test('snippets skip safety boxes and show the matching body line', async ({ page }) => {
  await ready(page);
  await search(page, 'power supply');
  const hit = page.locator('#results .top .opt');
  await expect(hit.locator('.sb')).toContainText('Isolate the power supply.');
  expect(await hit.locator('.sb').innerText()).not.toMatch(/DANGER|approved procedure/);
});

test('every keyboard character can be typed without errors', async ({ page }) => {
  const errors = await ready(page);
  const chars = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  for (const c of chars) {
    for (const q of [c, `pump${c}`, `${c}45`, `${c}${c}${c}`]) {
      await page.locator('#q').fill(q);
      await expect(page.locator('#results')).toHaveAttribute('data-q', q.trim() ? q : '');
    }
  }
  await search(page, chars);
  expect(errors).toEqual([]);
});

test('makes no network requests and is locked against them', async ({ page }) => {
  const requests = [];
  page.on('request', (r) => { if (!/^(file|blob|data):/.test(r.url())) requests.push(r.url()); });
  await ready(page);
  await search(page, 'pump');
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute('content', /connect-src 'none'/);
  expect(requests).toEqual([]);
});

test('keyboard: arrows move, Enter opens the page, Ctrl+C copies, Esc clears', async ({ page }) => {
  await ready(page);
  await search(page, '45-1120');
  await expect(page.locator('#results .top .opt')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Control+c');
  expect(await page.evaluate(() => window.copied)).toEqual(['HP-200 Hydraulic Pump Overhaul (Hydraulic Pump HP-200), page 2']);
  await Promise.all([page.waitForEvent('popup'), page.keyboard.press('Enter')]);
  expect(await page.evaluate(() => window.opened)).toEqual([expect.stringMatching(/^blob:.*#page=2$/)]);
  await search(page, 'gear');
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.opt[aria-selected="true"]')).not.toHaveClass(/top/);
  await expect(page.locator('#q')).toHaveAttribute('aria-activedescendant', /^r\d+/);
  await page.keyboard.press('Escape');
  await expect(page.locator('#q')).toHaveValue('');
  await expect(page.locator('#results .opt')).toHaveCount(0);
});

test('shows 3 pages per manual and "Show all" expands in place', async ({ page }) => {
  await ready(page);
  await search(page, 'gear');
  const group = page.locator('.group[data-path="Landing Gear.pdf"]:not(.top)');
  await expect(group.locator('.opt:not(.more)')).toHaveCount(3);
  await expect(group.locator('.more')).toHaveText('Show all 7 pages');
  await group.locator('.more').click();
  await expect(group.locator('.opt:not(.more)')).toHaveCount(7);
  await expect(group.locator('.more')).toHaveCount(0);
});

test('preview draws the page and highlights the words', async ({ page }) => {
  await ready(page);
  await search(page, 'MS28775-228');
  await expect(page.locator('#pv-head')).toContainText('HP-200 Hydraulic Pump Overhaul, page 3');
  await expect(page.locator('#results .top .pg')).toHaveText('Page 3');
  await expect(page.locator('#pv-canvas')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const c = document.querySelector('#pv-marks');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n;
  })).toBeGreaterThan(50);
});

test('lists problem manuals', async ({ page }) => {
  await ready(page);
  await expect(page.locator('#problems summary')).toHaveText('Problems (3)');
  await expect(page.locator('#problems li')).toHaveText([
    'broken.pdf: could not be read',
    'Hydraulic Pump HP-200.pdf: 1 of 6 pages have no text',
    'Scanned Sheet.pdf: no searchable text (scanned images); search cannot find anything in it',
  ]);
});

/** Clicks "Save support report" and returns what was copied. @param {import('@playwright/test').Page} page */
async function supportReport(page) {
  await page.evaluate(() => { navigator.clipboard.writeText = async (/** @type {string} */ s) => { /** @type {any} */ (window).copied = s; }; });
  await page.locator('#copy-support').click();
  await expect(page.locator('#copy-support')).toHaveText(/^Copied/);
  return page.evaluate(() => /** @type {any} */ (window).copied);
}

test('support report has debug info, state, problems and the library profile, without any manual words', async ({ page }) => {
  await ready(page);
  await search(page, 'hydraulic');
  const report = await supportReport(page);
  for (const heading of ['Summary', 'Debug info', 'Timings', 'Recent actions', 'Problems', 'Library profile']) {
    expect(report).toContain(`== ${heading}`);
  }
  expect(report).toMatch(/browser: .*Chromium/);
  expect(report).toMatch(/devicePixelRatio/);
  expect(report).toMatch(/theme (light|dark)/);
  expect(report).toMatch(/index format \d+/);
  expect(report).toMatch(/\d+ manuals, \d+ pages/);
  expect(report).toMatch(/\d+ with problems, \d+ unreadable; 0 errors or warnings/);
  expect(report).not.toContain('== Errors and warnings');
  expect(report).toMatch(/startup until ready: 1x/);
  expect(report).toMatch(/search, \d+ matching pages/);
  expect(report).toMatch(/ERROR could not be read/);
  expect(report).toContain('== Corrected automatically');
  expect(report).toMatch(/titles with revision or date text removed: \d+/);
  expect(report).toMatch(/manuals with no searchable text .*: 1/);
  expect(report).toMatch(/no searchable text \| empty 2\/2/);
  expect(report).toMatch(/empty 1\/6 \[\d+\]/);
  expect(report).toMatch(/== (Type 1|Other \(remaining types\)): \d+ manuals/);
  expect(report).not.toContain('search, hydraulic');
  // Neither the file names, the search word nor any manual text may appear.
  expect(report).not.toMatch(/broken\.pdf|hydraulic|pump|HP-200/i);
});

test('support report keeps error types but masks error words', async ({ page }) => {
  await ready(page);
  await page.evaluate(() => {
    console.error(new TypeError('Cannot read secret-search-term of Hydraulic-Pump.pdf'));
    console.warn('Warning: could not open "Pump Manual HP-200.pdf" for term pressure');
    setTimeout(() => { throw new RangeError('Boom pumpword'); }, 0);
  });
  await page.waitForTimeout(100);
  const report = await supportReport(page);
  expect(report).toContain('== Errors and warnings');
  expect(report).toMatch(/error: TypeError \[Words\]/);
  expect(report).toMatch(/uncaught: RangeError \[Words\]/);
  expect(report).not.toMatch(/secret|pump|pressure|HP-200/i);
});

test('remembers the index after reopening, and re-reads only changed manuals', async ({ page }) => {
  const folder = join(dir, 'Changing');
  writeManuals(folder);
  await ready(page, folder);
  await page.reload();
  await expect(page.locator('#count')).toContainText(`${READABLE} manuals`);
  await search(page, 'hydraulic pump');
  expect(await topHit(page)).toBe('Hydraulic Pump HP-200.pdf p1');

  // Change one manual, remove another, add a new one, then check the folder again.
  writeFileSync(join(folder, 'Valve Assembly.pdf'), makePdf([['Check Valve Assembly'], ['Revised spring P/N 88-4400']], 'Check Valve Assembly'));
  utimesSync(join(folder, 'Valve Assembly.pdf'), new Date(), new Date(Date.now() + 5000));
  rmSync(join(folder, 'Landing Gear.pdf'));
  writeFileSync(join(folder, 'New Manual.pdf'), makePdf([['Brake caliper rebuild']], 'Brakes'));
  await page.keyboard.press('Escape');
  await page.locator('#recheck').setInputFiles(folder);
  await expect.poll(() => page.evaluate(() => window.progress.includes('Reading manuals: 2 of 2'))).toBe(true);
  await expect(page.locator('#progress')).toBeEmpty();
  await expect(page.locator('#count')).toContainText(`${READABLE} manuals, `);
  await search(page, '88-4400');
  expect(await topHit(page)).toBe('Valve Assembly.pdf p2');
  await search(page, '77-3300');
  await expect(page.locator('#results .opt')).toHaveCount(0);
  await search(page, 'caliper');
  expect(await topHit(page)).toBe('New Manual.pdf p1');
  await search(page, 'landing');
  await expect(page.locator('.group[data-path="Landing Gear.pdf"]')).toHaveCount(0);

  // The changelog notes the update (with a page diff), the removal and the addition, but not the first read.
  await expect(page.locator('#changes-open')).toHaveText('What changed (3)');
  await page.locator('#changes-open').click();
  const log = await page.locator('#changes-list').innerText();
  expect(log).toContain('Updated: Check Valve Assembly (Valve Assembly.pdf)');
  expect(log).toMatch(/Text changed on page 2/);
  expect(log).toContain('Removed: ');
  expect(log).toContain('Landing Gear.pdf');
  expect(log).toContain('Added: Brakes (New Manual.pdf)');
  await page.locator('#changes-copy').click();
  expect(await page.evaluate(() => window.copied.at(-1))).toContain('Valve Assembly.pdf');
});

test('a second PC loads the index from DeskLamp\'s folder instead of reading every manual', async ({ browser }) => {
  const pcA = await (await browser.newContext()).newPage();
  await ready(pcA, join(dir, 'Manuals'), {});
  await expect.poll(() => pcA.evaluate(() => Object.keys(window.saved))).toEqual(['desklamp-index.gz']);
  const saved = await pcA.evaluate(() => window.saved);

  const pcB = await (await browser.newContext()).newPage();
  const errors = await ready(pcB, join(dir, 'Manuals'), saved);
  expect(await pcB.evaluate(() => window.progress.filter((t) => t?.startsWith('Reading')))).toEqual([]);
  await search(pcB, '45-1120');
  expect(await topHit(pcB)).toBe('Hydraulic Pump HP-200.pdf p2');
  expect(errors).toEqual([]);
});

/** A stand-in manuals folder in memory. @param {{name: string, files: Record<string, string>}[]} folders base64 PDFs by name */
function fakeManualFolders(folders) {
  const make = ({ name, files }) => {
    const dir = {
      kind: 'directory', name,
      queryPermission: async () => 'granted', requestPermission: async () => 'granted', isSameEntry: async (o) => o === dir,
      getFileHandle: async (n) => {
        if (!(n in files)) throw new DOMException('missing', 'NotFoundError');
        return { kind: 'file', name: n, getFile: async () => new File([Uint8Array.from(atob(files[n]), (c) => c.charCodeAt(0))], n, { lastModified: 1000 }) };
      },
      values: async function* () {
        for (const [n, b] of Object.entries(files)) {
          const blob = new Blob([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))]);
          yield { kind: 'file', name: n, getFile: async () => new File([blob], n, { lastModified: 1000 }) };
        }
      },
    };
    return dir;
  };
  const queue = folders.map(make);
  const data = window.showDirectoryPicker;
  window.showDirectoryPicker = async (o) => (o?.id === 'desklamp' ? data(o) : queue.shift());
}

test('several manuals folders are searched together, shared with another PC, and can be removed', async ({ browser }) => {
  const b64 = (name) => readFileSync(join(dir, 'Manuals', name)).toString('base64');
  const readable = Object.keys(MANUALS).filter((n) => !n.includes('/'));
  const extra = makePdf([['Gasket torque sequence', 'Tighten in a star pattern']], 'Gasket Guide').toString('base64');
  const folders = [
    { name: 'Manuals', files: Object.fromEntries(readable.map((n) => [n, b64(n)])) },
    { name: 'Extra', files: { 'Gasket Guide.pdf': extra } },
  ];
  const open = async (seed, list) => {
    const page = await (await browser.newContext()).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(fakeDataFolder, seed);
    await page.addInitScript(fakeManualFolders, list);
    await page.goto(PAGE);
    await page.locator('#pick-data').click();
    await expect(page.locator('#data-done')).toBeVisible();
    return { page, errors };
  };
  const { page: a, errors } = await open({}, folders);
  await a.locator('#pick').click();
  await expect(a.locator('#count')).toContainText(`${readable.length} manuals`, { timeout: 30000 });
  await a.locator('#change').click();
  await a.locator('#add-folder').click();
  await expect(a.locator('#folders-list li')).toHaveCount(2);
  await a.keyboard.press('Escape');
  await expect(a.locator('#count')).toContainText(`${readable.length + 1} manuals`, { timeout: 30000 });
  await expect(a.locator('#progress')).toBeEmpty();
  await search(a, 'gasket torque');
  expect(await topHit(a)).toBe('Extra:Gasket Guide.pdf p1');
  await search(a, '45-1120');
  expect(await topHit(a)).toBe('Hydraulic Pump HP-200.pdf p2');
  await expect.poll(() => a.evaluate(() => Object.keys(window.saved))).toEqual(['desklamp-index.gz']);
  await expect.poll(() => a.evaluate(() => window.saved['desklamp-index.gz'].length)).toBeGreaterThan(100);
  const saved = await a.evaluate(() => window.saved);

  // Another PC gets both folders from the shared index and is asked to choose the one it does not have.
  const { page: b, errors: errorsB } = await open(saved, []);
  await expect(b.locator('#count')).toContainText(`${readable.length + 1} manuals`, { timeout: 30000 });
  await search(b, 'gasket torque');
  expect(await topHit(b)).toBe('Extra:Gasket Guide.pdf p1');
  await b.locator('#change').click();
  await expect(b.locator('#folders-list li')).toHaveCount(2);
  await expect(b.locator('#folders-list li').nth(1)).toContainText('Choose this folder on this PC');

  // Removing a folder drops its manuals, and the other PC sees that after loading the index.
  await a.locator('#change').click();
  const rm = a.locator('#folders-list li').nth(1).getByRole('button', { name: /^Remove/ });
  await rm.click();
  await rm.click();
  await expect(a.locator('#folders-list li')).toHaveCount(1);
  await a.keyboard.press('Escape');
  await search(a, 'gasket torque');
  await expect(a.locator('#results .group[data-path^="Extra:"]')).toHaveCount(0);
  await search(a, '45-1120');
  expect(await topHit(a)).toBe('Hydraulic Pump HP-200.pdf p2');
  expect(errors).toEqual([]);
  expect(errorsB).toEqual([]);
});

test('a read-only DeskLamp folder opens in viewer mode: searches at once, writes nothing, asks for manuals only when needed', async ({ browser }) => {
  const pcA = await (await browser.newContext()).newPage();
  await ready(pcA, join(dir, 'Manuals'), {});
  await expect.poll(() => pcA.evaluate(() => Object.keys(window.saved))).toEqual(['desklamp-index.gz']);
  const saved = await pcA.evaluate(() => window.saved);
  const flat = Object.keys(MANUALS).filter((n) => !n.includes('/'));
  const folder = [{ name: 'Manuals', files: Object.fromEntries(flat.map((n) => [n, readFileSync(join(dir, 'Manuals', n)).toString('base64')])) }];

  const viewer = await (await browser.newContext()).newPage();
  const errors = [];
  viewer.on('pageerror', (e) => errors.push(e.message));
  await viewer.addInitScript(() => { window.readOnlyData = true; });
  await viewer.addInitScript(fakeDataFolder, saved);
  await viewer.addInitScript(fakeManualFolders, folder);
  await viewer.addInitScript(() => {
    const pick = window.showDirectoryPicker;
    window.picks = [];
    window.showDirectoryPicker = async (o) => { window.picks.push(o?.id); return pick(o); };
    window.opened = [];
    window.open = (url) => { window.opened.push(String(url)); return null; };
  });
  await viewer.goto(PAGE);
  await viewer.locator('#pick-data').click();
  // The index is searchable straight away, with no manuals folder chosen.
  await expect(viewer.locator('#setup')).toBeHidden();
  await expect(viewer.locator('#count')).toContainText(`${READABLE} manuals`, { timeout: 30000 });
  await expect(viewer.locator('#viewer-note')).toBeVisible();
  await expect(viewer.locator('#reindex')).toBeHidden();
  await search(viewer, '45-1120');
  expect(await topHit(viewer)).toBe('Hydraulic Pump HP-200.pdf p2');
  expect(await viewer.evaluate(() => window.picks)).toEqual(['desklamp']);
  await expect(viewer.locator('#pv-head button')).toHaveText('Choose folder');
  // Corrections are off, and nothing is written to the shared folder.
  await viewer.keyboard.press('F2');
  await expect(viewer.locator('#edit')).not.toHaveAttribute('open', '');
  for (const id of ['#data', '#copy-support', '#reindex']) await expect(viewer.locator(id)).toBeHidden();
  await expect(viewer.locator('#setup')).toBeHidden();
  // Connect manuals only maps the owner's folders to this PC: no adding or removing.
  await expect(viewer.locator('#change')).toHaveText('Connect manuals');
  await viewer.locator('#change').click();
  await expect(viewer.locator('#folders-list li')).toHaveCount(1);
  await expect(viewer.locator('#folders-list li')).toContainText('Choose this folder on this PC');
  await expect(viewer.locator('#add-folder')).toBeHidden();
  await expect(viewer.locator('#folders-list').getByRole('button', { name: /^Remove/ })).toHaveCount(0);
  await viewer.keyboard.press('Escape');
  // Opening a result asks for the manuals folder, then shows the page.
  await viewer.locator('#q').press('Enter');
  await expect.poll(() => viewer.evaluate(() => window.opened.length)).toBe(1);
  expect(await viewer.evaluate(() => window.picks)).toEqual(['desklamp', 'manuals']);
  await viewer.locator('#q').press('ArrowDown');
  await viewer.locator('#q').press('ArrowUp');
  await expect(viewer.locator('#pv-canvas')).toBeVisible();
  expect(await viewer.evaluate(() => Object.keys(window.saved))).toEqual([]);
  // Stop viewing goes back to setup.
  await viewer.locator('#viewer-leave').click();
  await expect(viewer.locator('#setup')).toBeVisible();
  await expect(viewer.locator('#viewer-note')).toBeHidden();
  await expect(viewer.locator('#data')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a viewer sees what to do when the shared index is from a different version', async ({ browser }) => {
  const old = gzipSync('{"format":1}\n').toString('base64');
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => { window.readOnlyData = true; });
  await page.addInitScript(fakeDataFolder, { 'desklamp-index.gz': old });
  await page.goto(PAGE);
  await page.locator('#pick-data').click();
  await expect(page.locator('#banner')).toContainText('different version of DeskLamp');
  await expect(page.locator('#reindex')).toBeHidden();
});

test('shows the name from the first page, and corrections are kept and searchable', async ({ page }) => {
  await ready(page);
  await search(page, 'accumulator servicing');
  expect(await topHit(page)).toBe('DOC-11-MA-0008.pdf p1');
  await expect(page.locator('#results .top h2')).toHaveText('Hydraulic Accumulator Servicing  DOC-11-MA-0008 · MA');
  await search(page, 'nitrogen');
  await expect(page.locator('#results .top .pg')).toHaveText('Page 2 · ≈ 2 Precharge');
  await page.keyboard.press('F2');
  await page.locator('#edit-title').fill('Accumulator precharge card');
  await page.locator('#edit-rev').fill('C');
  await page.locator('#edit-typename').fill('Manual');
  await page.locator('#edit button[value="save"]').click();
  await expect(page.locator('#results .top h2')).toHaveText('Accumulator precharge card  DOC-11-MA-0008 · Manual · Rev C');
  await search(page, 'precharge card');
  expect(await topHit(page)).toMatch(/^DOC-11-MA-0008\.pdf p/);
  await page.reload();
  await expect(page.locator('#count')).toContainText(`${READABLE} manuals`);
  await search(page, 'nitrogen');
  await expect(page.locator('#results .top h2')).toHaveText('Accumulator precharge card  DOC-11-MA-0008 · Manual · Rev C');
});

test('narrows results to one document type', async ({ page }) => {
  await ready(page);
  await search(page, 'check');
  await expect(page.locator('#types button').first()).toHaveText(/^All \d+$/);
  await expect(page.locator('#types button[data-type="FO"]')).toHaveText('FO 1');
  await page.locator('#types button[data-type="FO"]').click();
  await expect(page.locator('#results .group')).toHaveCount(1);
  await expect(page.locator('#results .top')).toHaveAttribute('data-path', 'DOC-07-FO-0004.pdf');
  await expect(page.locator('#results .top h2')).toHaveText('Daily Cleaning Check Form  DOC-07-FO-0004 · FO · Rev A');
});

test('shows section, revision and printed page, and finds pages by section', async ({ page }) => {
  await ready(page);
  await search(page, 'compact system removal');
  await expect(page.locator('#results .top h2')).toHaveText('Component Maintenance Manual Complete Toilet Module  DOC-25-MA-0101 · MA · Rev B');
  await expect(page.locator('#results .top .pg')).toHaveText('Page 3 (printed 3 of 4) · 2 Maintenance › 2.1 Removal · exact phrase');
  await search(page, 'toilet installation');
  expect(await topHit(page)).toBe('DOC-25-MA-0101.pdf p4');
});

test('detects headings, revision, titles and printed pages from varied layouts', async ({ page }) => {
  await ready(page);
  await search(page, 'quartz alignment');
  await expect(page.locator('#results .top h2')).toHaveText('Quartz Calibrator Guide  Chapter Guide · Rev D');
  await expect(page.locator('#results .top .pg')).toContainText('Chapter 2 Quartz alignment');
  // A "Contents" heading is not a title, so the PDF's own title is used.
  await search(page, 'introduction reference handbook');
  await expect(page.locator('#results .top h2')).toContainText('Quartz Reference Handbook');
  // A file path in the PDF's title is ignored in favour of the file name.
  await search(page, 'appendix data tables');
  await expect(page.locator('#results .top h2')).toContainText('Path Title');
  await expect(page.locator('#results .top h2')).not.toContainText('Docs');
  // Page numbers printed alone count when they keep a steady offset from the PDF page.
  await search(page, 'gauge bravo procedure');
  await expect(page.locator('#results .top .pg')).toContainText('Page 2 (printed 4)');
  // A revision field on the cover line is not part of the title.
  await search(page, 'spindle valve reseating');
  await expect(page.locator('#results .top h2')).toContainText('Valve Overhaul');
  await expect(page.locator('#results .top h2')).not.toContainText('Revision');
  // Bare numbers and bracketed labels are not headings; a number alone on its line joins the next line.
  await search(page, 'turbine casing');
  await expect(page.locator('#results .top .pg')).toContainText('Casing Inspection');
  await expect(page.locator('#results .top .pg')).not.toContainText('NOTE');
  await search(page, 'manifold clamps');
  await expect(page.locator('#results .top .pg')).toContainText('3 Gasket Removal');
  // "n/N" footers are used when they keep a steady offset, even if N is not the manual's length.
  await search(page, 'sensor flange calibration three');
  await expect(page.locator('#results .top .pg')).toContainText('Page 3 (printed 5)');
});

for (const scheme of ['light', 'dark']) {
  test(`has no WCAG 2.2 AA problems (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await ready(page);
    await search(page, 'torque');
    await page.addScriptTag({ path: join(import.meta.dirname, '..', 'node_modules', 'axe-core', 'axe.min.js') });
    const found = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }).then((r) => r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' | ')}`)));
    expect(found).toEqual([]);
  });
}

for (const scheme of /** @type {const} */ (['light', 'dark'])) {
  test(`no blank white page box is ever shown (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.addInitScript(() => {
      /** @type {any} */ (window).blankSeen = 0;
      const tick = () => {
        const c = /** @type {HTMLCanvasElement | null} */ (document.getElementById('pv-canvas'));
        if (c && c.offsetWidth > 0) {
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let any = false;
          for (let i = 3; i < d.length; i += 4) if (d[i]) { any = true; break; }
          if (!any) /** @type {any} */ (window).blankSeen++;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await ready(page);
    await expect(page.locator('#pv-canvas')).toBeHidden();
    await search(page, 'MS28775-228');
    await expect(page.locator('#pv-canvas')).toBeVisible();
    await search(page, 'hydraulic');
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(1000);
    expect(await page.evaluate(() => /** @type {any} */ (window).blankSeen)).toBe(0);
  });
}
