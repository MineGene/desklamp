// Diagnostics for the support report: recent errors, timings and an action trail, kept in memory only.
// Loaded as a classic script after search.js, so everything here is global. Nothing is sent anywhere.

const DEBUG_START = performance.now();
/** @type {{t: number, kind: string, msg: string, n: number}[]} */
const consoleLog = [];
/** @type {{t: number, what: string}[]} */
const actionTrail = [];
/** @type {Record<string, number[]>} */
const timings = {};

/** @template T @param {T[]} list @param {T} item @param {number} max */
function pushCapped(list, item, max) {
  list.push(item);
  if (list.length > max) list.shift();
}

const sinceStart = () => Math.round((performance.now() - DEBUG_START) / 100) / 10;

/**
 * A message with its words replaced by placeholders (see maskLine). Error type names such as
 * TypeError are kept so the kind of failure stays readable.
 * @param {unknown} s
 */
function maskMessage(s) {
  const first = String(s).split('\n')[0];
  return first.split(/(\b[A-Za-z]*(?:Error|Exception)\b)/)
    .map((part, i) => (i % 2 ? part : maskLine(part, 120)))
    .filter(Boolean).join(' ').slice(0, 160);
}

/** @param {string} kind @param {unknown} text */
function noteConsole(kind, text) {
  const msg = maskMessage(text);
  const last = consoleLog.at(-1);
  if (last && last.kind === kind && last.msg === msg) { last.n++; return; }
  pushCapped(consoleLog, { t: sinceStart(), kind, msg, n: 1 }, 50);
}

/** @param {unknown} x */
const describe = (x) => (typeof x === 'string' ? x : x instanceof Error ? `${x.name} ${x.message}` : (/** @type {any} */ (x))?.name || typeof x);

for (const kind of /** @type {const} */ (['error', 'warn'])) {
  const original = console[kind].bind(console);
  console[kind] = (/** @type {any[]} */ ...args) => {
    try { noteConsole(kind, args.map(describe).join(' ')); } catch { /* never get in the way of logging */ }
    original(...args);
  };
}
addEventListener('error', (e) => noteConsole('uncaught', `${describe(e.error ?? e.message)}${e.lineno ? ` line ${e.lineno}` : ''}`));
addEventListener('unhandledrejection', (e) => noteConsole('rejected', describe(e.reason)));

/** Notes something the person did, without search words or file names. @param {string} what */
const trail = (what) => pushCapped(actionTrail, { t: sinceStart(), what }, 40);

/** Notes how long something took. @param {string} name @param {number} ms */
const timed = (name, ms) => pushCapped(timings[name] ||= [], Math.round(ms), 30);

/** Lines describing the browser and window. */
function environmentLines() {
  const ua = navigator.userAgent;
  const edge = ua.match(/Edg\/([\d.]+)/)?.[1];
  const chrome = ua.match(/Chrome\/([\d.]+)/)?.[1];
  const media = (/** @type {string} */ q) => matchMedia(q).matches;
  return [
    `browser: ${edge ? `Edge ${edge}` : 'not Edge'}${chrome ? `, Chromium ${chrome}` : ''}, ${/** @type {any} */ (navigator).userAgentData?.platform || navigator.platform}`,
    `window ${innerWidth}x${innerHeight}, screen ${screen.width}x${screen.height}, devicePixelRatio ${devicePixelRatio} (OS scaling times browser zoom), page scale ${visualViewport?.scale ?? 1}`,
    `theme ${media('(prefers-color-scheme: dark)') ? 'dark' : 'light'}, forced colors ${media('(forced-colors: active)') ? 'on' : 'off'}, ` +
      `reduced motion ${media('(prefers-reduced-motion: reduce)') ? 'on' : 'off'}, high contrast ${media('(prefers-contrast: more)') ? 'on' : 'off'}`,
    `cores ${navigator.hardwareConcurrency}, memory ${/** @type {any} */ (navigator).deviceMemory ?? '?'} GB, language ${navigator.language}`,
  ];
}

/** One line per measured thing: how many times, median and slowest, in milliseconds. */
function timingLines() {
  const out = Object.entries(timings).map(([name, v]) => {
    const sorted = [...v].sort((a, b) => a - b);
    return `${name}: ${v.length}x, median ${sorted[sorted.length >> 1]} ms, slowest ${sorted.at(-1)} ms`;
  });
  return out.length ? out : ['none yet'];
}

/** The recent errors and warnings, oldest first. */
function consoleLines() {
  return consoleLog.length ? consoleLog.map((c) => `+${c.t}s ${c.kind}${c.n > 1 ? ` x${c.n}` : ''}: ${c.msg}`) : ['none'];
}

/** What was done lately, oldest first. */
function trailLines() {
  return actionTrail.length ? actionTrail.map((a) => `+${a.t}s ${a.what}`) : ['none'];
}
