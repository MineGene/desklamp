import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
    rows.push({ search: cells[0], manual: cells[1], page: Number(cells[2]) });
  }
  return rows;
}

let dir = '';
test.beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'manuals-'));
  writeManuals(join(dir, 'Manuals'));
});
test.afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Opens the page with the older folder picker (automated browsers can't answer the newer one) and reads the manuals. */
async function ready(page, folder = join(dir, 'Manuals')) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => {
    delete Object.getPrototypeOf(window).showDirectoryPicker;
    delete window.showDirectoryPicker;
    window.copied = [];
    navigator.clipboard.writeText = async (t) => { window.copied.push(t); };
    // Record what gets opened: the test browser has no PDF viewer, so the new tab itself may stay blank.
    window.opened = [];
    const open = window.open.bind(window);
    window.open = (url, ...rest) => { window.opened.push(String(url)); return open(url, ...rest); };
  });
  await page.goto(PAGE);
  await page.locator('#pick-old').setInputFiles(folder);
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
  return g ? `${g.dataset.path} p${g.querySelector('.pg')?.textContent?.replace('Page ', '')}` : 'no results';
});

test('every test search finds the expected page first', async ({ page }) => {
  const errors = await ready(page);
  const rows = parseCsv(readFileSync(join(import.meta.dirname, 'searches.csv'), 'utf8'));
  expect(rows.length).toBeGreaterThan(10);
  for (const r of rows) {
    await search(page, r.search);
    expect.soft(await topHit(page), `search: ${r.search}`).toBe(`${r.manual} p${r.page}`);
  }
  expect(errors).toEqual([]);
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
  expect(await page.evaluate(() => window.copied)).toEqual(['Hydraulic Pump HP-200, page 2']);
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
  await expect(page.locator('#pv-head')).toContainText('Hydraulic Pump HP-200, page 3');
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
  await expect(page.locator('#problems summary')).toHaveText('Problems (2)');
  await expect(page.locator('#problems li')).toHaveText(['broken.pdf: could not be read', 'Hydraulic Pump HP-200.pdf: 1 of 6 pages have no text']);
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
  await expect(page.locator('#count')).toContainText(`${READABLE} manuals, `);
  await expect(page.locator('#progress')).toBeEmpty();
  await search(page, '88-4400');
  expect(await topHit(page)).toBe('Valve Assembly.pdf p2');
  await search(page, '77-3300');
  await expect(page.locator('#results .opt')).toHaveCount(0);
  await search(page, 'caliper');
  expect(await topHit(page)).toBe('New Manual.pdf p1');
  await search(page, 'landing');
  await expect(page.locator('.group[data-path="Landing Gear.pdf"]')).toHaveCount(0);
});
