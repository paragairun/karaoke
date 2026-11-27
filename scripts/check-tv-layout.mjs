// =============================================================================
// check-tv-layout.mjs — does the Sing page still fit sideways?
// =============================================================================
// WHY THIS EXISTS
// ---------------
// The Sing page is a fixed-height column — header, lyrics, controls — with
// overflow-hidden. A phone held sideways leaves about 360px of height, and
// without the compact rules the chrome squeezes the lyrics to nothing and
// CLIPS them, silently: no scrollbar, no error, just missing words.
//
// That is not something unit tests can see, because it is a question about
// layout at a particular viewport. So this renders the page's structure
// against the REAL built stylesheet at the sizes that matter and measures
// whether the content still fits.
//
// RUNNING IT
//   bun run build            # the stylesheet must exist
//   node scripts/check-tv-layout.mjs
//
// Playwright is not a dependency of this project — it is a few hundred MB and
// nothing else needs it — so the script says so and exits cleanly if it is
// absent rather than failing a build.
//
// Pass --screenshots to also write PNGs next to the measurements.
// =============================================================================

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const PORT = 8211;

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  console.log('playwright is not installed; skipping the TV layout check.');
  console.log('  npm i -D playwright && npx playwright install chromium');
  process.exit(0);
}

let css;
try {
  const html = await readFile(join(DIST, 'index.html'), 'utf8');
  const cssName = html.match(/assets\/[^"]+\.css/)?.[0];
  if (!cssName) throw new Error('no stylesheet linked from dist/index.html');
  css = await readFile(join(DIST, cssName), 'utf8');
} catch (e) {
  console.error(`Could not read the built stylesheet (${e.message}). Run the build first.`);
  process.exit(1);
}

// A stand-in for the Sing page carrying the same structure and the same
// data-sing-* hooks the stylesheet targets. Deliberately static: this is a
// test of the CSS, not of React.
const markup = (attrs) => `<!doctype html><html class="dark"><head><meta charset="utf-8">
<style>${css}</style></head><body>
<div data-sing-root ${attrs} class="dark h-[100dvh] bg-background flex flex-col overflow-hidden">
  <header data-sing-chrome="header" class="glass border-b border-border px-3 py-2 flex items-center gap-2 shrink-0">
    <div class="flex-1 min-w-0"><h1 class="font-semibold text-sm truncate">Tum Hi Ho</h1>
    <p class="text-xs text-muted-foreground truncate">Arijit Singh</p></div>
  </header>
  <div data-sing-chrome="content" class="flex-1 flex flex-col items-center justify-center px-4 py-6 overflow-hidden min-h-0">
    <div data-sing-chrome="stack" class="w-full max-w-4xl flex flex-col items-center gap-6">
      <div data-sing-chrome="helpers" class="flex items-center gap-2 flex-wrap justify-center">
        <button class="text-xs text-muted-foreground rounded-full px-3 py-1 border border-border">Wrong lyrics? Refresh</button>
        <button class="text-xs text-muted-foreground rounded-full px-3 py-1 border border-border">Upload lyrics</button>
      </div>
      <div data-sing-lyric="other" class="text-center w-full text-2xl md:text-3xl opacity-50 leading-normal">तेरे लिए ही जिया मैं</div>
      <div data-sing-lyric="current" class="text-center w-full text-4xl md:text-5xl font-bold leading-normal">तुम ही हो अब तुम ही हो</div>
      <div data-sing-lyric="other" class="text-center w-full text-2xl md:text-3xl opacity-50 leading-normal">ज़िंदगी अब तुम ही हो</div>
    </div>
  </div>
  <div data-sing-chrome="panel" class="glass border-t border-border px-4 pt-3 pb-3 shrink-0">
    <div class="flex items-end justify-between mb-3 max-w-4xl mx-auto">
      <div class="text-xs text-muted-foreground">Acc 82%<br>Flow 74%</div>
      <p class="text-5xl font-bold text-gradient">841</p>
      <div class="text-xs text-muted-foreground">Great</div>
    </div>
    <div class="flex items-center gap-3 max-w-4xl mx-auto"><div class="h-1 flex-1 bg-muted rounded-full"></div></div>
  </div>
</div></body></html>`;

const CASES = [
  { name: 'phone portrait',  attrs: '',                                     w: 390,  h: 844,  minLyricPx: 30 },
  { name: 'phone landscape', attrs: 'data-compact="on"',                    w: 844,  h: 390,  minLyricPx: 30 },
  { name: 'TV mode 720p',    attrs: 'data-compact="on" data-tv="on"',       w: 1280, h: 720,  minLyricPx: 70 },
  { name: 'TV mode 1080p',   attrs: 'data-compact="on" data-tv="on"',       w: 1920, h: 1080, minLyricPx: 90 },
];

let current = '';
const server = createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(current);
});
await new Promise(resolve => server.listen(PORT, resolve));

const wantShots = process.argv.includes('--screenshots');
const browser = await chromium.launch();
let failures = 0;

for (const c of CASES) {
  current = markup(c.attrs);
  const page = await browser.newPage({ viewport: { width: c.w, height: c.h }, deviceScaleFactor: 2 });
  await page.goto(`http://localhost:${PORT}/`, { waitUntil: 'networkidle' });

  const m = await page.evaluate(() => {
    const box = (sel) => document.querySelector(sel).getBoundingClientRect();
    const content = box('[data-sing-chrome="content"]');
    const stack = box('[data-sing-chrome="stack"]');
    return {
      contentH: Math.round(content.height),
      stackH: Math.round(stack.height),
      lyricPx: parseFloat(getComputedStyle(document.querySelector('[data-sing-lyric="current"]')).fontSize),
      helpersHidden: getComputedStyle(document.querySelector('[data-sing-chrome="helpers"]')).display === 'none',
    };
  });

  // The two things that actually matter: nothing clipped, and type big enough
  // for the distance the screen is being read from.
  const fits = m.stackH <= m.contentH;
  const bigEnough = m.lyricPx >= c.minLyricPx;
  const ok = fits && bigEnough;
  if (!ok) failures++;

  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(16)} ` +
    `lyrics ${String(Math.round(m.lyricPx)).padStart(3)}px  ` +
    `content ${String(m.contentH).padStart(4)}px  stack ${String(m.stackH).padStart(4)}px` +
    `${fits ? '' : '  ← CLIPPED'}${bigEnough ? '' : `  ← under ${c.minLyricPx}px`}` +
    `${m.helpersHidden ? '  helpers hidden' : ''}`,
  );

  if (wantShots) {
    await page.screenshot({ path: join(ROOT, `tv-layout-${c.name.replace(/\s+/g, '-')}.png`) });
  }
  await page.close();
}

await browser.close();
server.close();
process.exit(failures ? 1 : 0);
