import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer';

const [baseline, candidate] = process.argv.slice(2);
assert.ok(baseline && candidate, 'Usage: node scripts/perf/fees-font-cls.mjs <baseline-dist> <candidate-dist>');
const widths = [412, 640, 768, 900, 1024, 1280];
const height = 844;
const runs = 5;
const fontDelayMs = 550;
const settleMs = 150;
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const builds = Object.entries({ baseline, candidate }).map(([side, root]) => ({
  side,
  server: createServer(async (req, res) => {
    let path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/fees-hours/') path += 'index.html';
    const type = types[extname(path)];
    if (type && /^\/(?:fees-hours|_astro|fonts)\/[\w.-]+$/.test(path)) {
      try {
        const data = await readFile(join(root, '.' + path));
        res.writeHead(200, { 'Content-Type': type }).end(data);
        return;
      } catch {
        // The browser asserts success for measured resources.
      }
    }
    res.writeHead(404).end();
  }),
}));
let browser;
try {
  for (const { server } of builds) {
    await new Promise((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready));
  }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  console.log(JSON.stringify({ browser: await browser.version(), node: process.version, platform: process.platform, widths, height, deviceScaleFactor: 1, runs, fontDelayMs, settleMs }));
  for (const width of widths) {
    for (let run = 1; run <= runs; run++) {
      for (const { side, server } of builds) {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const page = await browser.newPage();
        try {
          await page.setViewport({ width, height, deviceScaleFactor: 1 });
          await page.setCacheEnabled(false);
          await page.evaluateOnNewDocument(() => {
            window.shifts = [];
            new PerformanceObserver((list) => window.shifts.push(...list.getEntries()
              .filter((entry) => !entry.hadRecentInput)
              .map(({ startTime, value }) => [startTime, value])))
              .observe({ type: 'layout-shift', buffered: true });
          });
          const held = [];
          const errors = [];
          let released = false;
          await page.setRequestInterception(true);
          const measured = (request) => request.url().startsWith(origin + '/') &&
            ['document', 'stylesheet', 'script', 'font'].includes(request.resourceType());
          page.on('request', (request) => {
            if (!measured(request)) return request.abort();
            if (!released && request.resourceType() === 'font') return held.push(request);
            return request.continue();
          });
          page.on('response', (response) => {
            if (!response.ok()) errors.push([new URL(response.url()).pathname, response.status()]);
          });
          page.on('requestfailed', (request) => {
            if (measured(request)) errors.push([new URL(request.url()).pathname, request.failure()?.errorText]);
          });
          assert.equal((await page.goto(`${origin}/fees-hours/`, { waitUntil: 'domcontentloaded' })).status(), 200);
          await page.waitForFunction(() => document.fonts.status === 'loading' && performance.getEntriesByName('first-contentful-paint').length > 0);
          await delay(fontDelayMs);
          const geometry = () => {
            const row = document.querySelector('a[href="#fees-2027-2028"]').parentElement;
            return {
              direction: getComputedStyle(row).flexDirection,
              rowHeight: row.getBoundingClientRect().height,
              gridTop: row.nextElementSibling.getBoundingClientRect().top,
              viewportWidth: document.documentElement.clientWidth,
              scrollWidth: document.documentElement.scrollWidth,
            };
          };
          const before = await page.evaluate(geometry);
          assert.ok(held.length, 'No font requests were deferred');
          released = true;
          await Promise.all(held.map((request) => request.continue()));
          await page.waitForFunction(() => [...document.fonts].some((font) => font.family === 'Inter' && font.status === 'loaded'));
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await delay(settleMs);
          const after = await page.evaluate(geometry);
          const entries = await page.evaluate(() => window.shifts);
          assert.deepEqual(errors, []);
          let cls = 0, score = 0, start = -Infinity, prev = -Infinity;
          for (const [time, value] of entries) {
            if (time - prev >= 1000 || time - start >= 5000) { start = time; score = 0; }
            prev = time;
            score += value;
            cls = Math.max(cls, score);
          }
          console.log(JSON.stringify({ side, width, run, cls, before, after, entries, heldFonts: held.length }));
        } finally {
          await page.close();
        }
      }
    }
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all(builds.map(({ server }) => new Promise((done) => server.close(done))));
  }
}
