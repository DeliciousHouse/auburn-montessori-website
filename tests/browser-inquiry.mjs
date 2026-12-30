import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import puppeteer from 'puppeteer';

const fixture = JSON.parse(await readFile(new URL('./fixtures/inquiry-contact.json', import.meta.url)));
const school = JSON.parse(await readFile(new URL('../src/data/site.json', import.meta.url)));
const root = resolve('dist');
let response = fixture;
let pendingResponse;
let onPending;
const pendingRequest = new Promise((done) => { onPending = done; });
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/inquiry-contact.json') {
    res.setHeader('Content-Type', 'application/json');
    if (response === null) { res.writeHead(404).end(); return; }
    if (response === 'pending') { pendingResponse = res; onPending(); return; }
    res.end(typeof response === 'string' ? response : JSON.stringify(response));
    return;
  }
  const file = resolve(root, '.' + (path.endsWith('/') ? path + 'index.html' : /\.[a-z]+$/i.test(path) ? path : path + '/index.html'));
  if (!file.startsWith(root + '/') && !file.startsWith(root + '\\')) { res.writeHead(403).end(); return; }
  try {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
    res.end(await readFile(file));
  } catch { res.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const candidates = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', puppeteer.executablePath()].filter(Boolean);
const executablePath = candidates.find((path) => existsSync(path));
let browser;
try {
  assert.ok(executablePath, 'Chrome is required for browser inquiry tests');
  browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (request) => request.url().startsWith(base + '/') ? request.continue() : request.abort());

  await test('synthetic contact renders exact links and enables the tour form', async () => {
    await page.goto(base + '/contact', { waitUntil: 'networkidle0' });
    await page.waitForFunction(() => !document.querySelector('#tour-request-form button').disabled);
    const info = await page.evaluate(() => ({
      email: document.querySelector('#inquiry-email').getAttribute('href'),
      phone: document.querySelector('#inquiry-phone').getAttribute('href'),
      text: document.querySelector('#general-inquiries').innerText,
      official: document.querySelector('#general-inquiries').nextElementSibling.textContent
    }));
    assert.equal(info.email, 'mailto:' + fixture.email);
    assert.equal(info.phone, 'tel:' + fixture.phone);
    assert.match(info.text, /Emma Stevenson-Greer/);
    assert.equal(info.official, 'Official school contact');
    await page.goto(base + '/educators', { waitUntil: 'domcontentloaded' });
    assert.equal(await page.$eval('a[href="/contact#general-inquiries"]', (link) => link.getAttribute('href')), '/contact#general-inquiries');
    await page.goto(base + '/schedule-a-tour', { waitUntil: 'networkidle0' });
    assert.match(page.url(), /\/contact#tour-request-form$/);
  });

  await test('loading keeps inquiry links and tour submission disabled', async () => {
    response = 'pending';
    await page.goto(base + '/contact', { waitUntil: 'domcontentloaded' });
    await pendingRequest;
    await page.waitForFunction(() => document.querySelector('#inquiry-status').textContent.includes('Loading'));
    assert.equal(await page.$eval('#tour-request-form button', (button) => button.disabled), true);
    assert.equal(await page.$eval('#inquiry-links', (links) => links.hidden), true);
    assert.ok(pendingResponse);
    pendingResponse.end(JSON.stringify(fixture));
    await page.waitForFunction(() => !document.querySelector('#tour-request-form button').disabled);
  });

  for (const [label, value] of [['missing', null], ['malformed JSON', '{'], ['invalid fields', { email: 'unsafe@example.org?cc=x', phone: fixture.phone }]]) {
    await test(`${label} contact fails closed`, async () => {
      response = value;
      await page.goto(base + '/contact', { waitUntil: 'networkidle0' });
      await page.waitForFunction(() => document.querySelector('#inquiry-status').textContent.includes('unavailable'));
      assert.equal(await page.$eval('#tour-request-form button', (button) => button.disabled), true);
      assert.equal(await page.$eval('#inquiry-email', (link) => link.hasAttribute('href')), false);
      assert.equal(await page.$eval('#inquiry-phone', (link) => link.hasAttribute('href')), false);
      assert.equal(await page.$eval('#inquiry-links', (links) => links.hidden), true);
    });
  }
  await test('official contact stays usable without JavaScript', async () => {
    await page.setJavaScriptEnabled(false);
    await page.goto(base + '/contact', { waitUntil: 'domcontentloaded' });
    assert.match(await page.$eval('#inquiry-status', (el) => el.textContent), /require JavaScript/);
    assert.equal(await page.$eval('#tour-request-form button', (button) => button.disabled), true);
    const official = await page.evaluate(() => {
      const heading = document.querySelector('#general-inquiries').nextElementSibling;
      const phone = heading.nextElementSibling.querySelector('a').getAttribute('href');
      const email = heading.nextElementSibling.nextElementSibling.querySelector('a').getAttribute('href');
      return { phone, email };
    });
    assert.equal(official.phone, 'tel:' + school.phone);
    assert.equal(official.email, 'mailto:' + school.email);
  });
} finally {
  await browser?.close();
  await new Promise((done) => server.close(done));
}
