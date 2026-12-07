// Builds DeskLamp.html: one self-contained page with the libraries inlined.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const lib = (p) => {
  const s = read(`node_modules/${p}`).replace(/\/\/# sourceMappingURL=\S*\s*$/, '');
  if (/<\/script|<!--/i.test(s)) throw new Error(`${p} contains text that would break the page`);
  return s;
};
const swap = (s, from, to, what) => {
  const out = s.replace(from, to);
  if (out === s) throw new Error(`build: could not ${what}`);
  return out;
};

// A page opened from a file can only start classic (non-module) workers, so unwrap the module syntax.
let pdfWorker = lib('pdfjs-dist/build/pdf.worker.min.mjs').replaceAll('import.meta.url', 'self.location.href');
pdfWorker = swap(pdfWorker, /export\s*\{\s*WorkerMessageHandler\s*\};?\s*$/, '', 'unwrap the PDF worker');
const miniSearch = swap(lib('minisearch/dist/es/index.js'), /export\s*\{\s*MiniSearch as default\s*\};?\s*$/, '', 'unwrap MiniSearch');
for (const [name, code] of [['PDF worker', pdfWorker], ['MiniSearch', miniSearch]]) {
  if (/\bimport\.meta\b|^\s*(import|export)\s/m.test(code)) throw new Error(`build: ${name} still has module syntax`);
}

// Release builds pass VERSION and DATE; local builds show "dev".
const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const VERSION = process.env.VERSION ? esc(process.env.VERSION + (process.env.DATE ? ` \u00b7 ${process.env.DATE}` : '')) : 'dev';

const parts = {
  VERSION,
  STYLES: read('src/styles.css'),
  PDFJS: lib('pdfjs-dist/build/pdf.min.mjs'),
  PDFJS_WORKER: pdfWorker,
  INDEX_WORKER: `${miniSearch}\n${read('src/search.js')}\n${read('src/worker.js')}`,
  SEARCH: read('src/search.js'),
  DEBUG: read('src/debug.js'),
  APP: read('src/app.js'),
};
let html = read('src/index.html');
for (const [k, v] of Object.entries(parts)) {
  const mark = `/*${k}*/`;
  if (html.split(mark).length !== 2) throw new Error(`build: expected one ${mark}`);
  html = html.split(mark).join(v);
}
mkdirSync(new URL('dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/DeskLamp.html', import.meta.url), html);
console.log(`dist/DeskLamp.html ${(html.length / 1048576).toFixed(2)} MB`);
