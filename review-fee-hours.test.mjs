import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import puppeteer from 'puppeteer';

const { schoolYear, programs } = JSON.parse(await readFile(new URL('./src/data/fees-hours-2027-2028.json', import.meta.url)));
const base = process.env.PREVIEW_URL ?? 'http://127.0.0.1:4321';

test('the next school year section shows each program’s hours on desktop and mobile', async (t) => {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setCacheEnabled(false);
    for (const width of [1440, 390, 320]) await t.test(`${width}px`, async () => {
      await page.setViewport({ width, height: 844, isMobile: width < 640 });
      assert.equal((await page.goto(new URL('/fees-hours/', base).href)).status(), 200);
      const text = await page.$eval(`#fees-${schoolYear}`, section => section.innerText);
      const missing = programs.map(program => program.hours).filter(hours => !text.toLowerCase().includes(hours.toLowerCase()));
      assert.deepEqual(missing, [], 'program hours missing from visible text');
    });
  } finally {
    await browser.close();
  }
});
