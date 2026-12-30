// The chat window against a fake /api/chat and /api/tour. Needs a built site: npm run build first.
// Set CHAT_SHOTS to a folder to save screenshots at 320, 390 and 1200 px.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import puppeteer from 'puppeteer';

const root = resolve('dist');
const TOUR = { href: '/schedule-a-tour', label: 'Schedule a tour' };
let status, chat, tour, seen;
const reset = () => {
  status = { ready: true, tour: true, limit: false };
  chat = (res) => stream(res, [{ text: 'Hello' }, { done: true, answer: 'Hello.', links: [] }]);
  tour = (res) => json(res, 200, { ok: true });
  seen = { gets: 0, chat: [], tour: [] };
};
const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const start = (res) => res.writeHead(200, { 'content-type': 'application/x-ndjson' });
const stream = (res, lines) => start(res).end(lines.map((line) => JSON.stringify(line) + '\n').join(''));

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    if (req.method === 'GET') { seen.gets += 1; return json(res, 200, status); }
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const kind = path === '/api/tour' ? 'tour' : 'chat';
    seen[kind].push(JSON.parse(body));
    return kind === 'tour' ? tour(res) : chat(res);
  }
  const file = resolve(root, '.' + (path.endsWith('/') ? path + 'index.html' : /\.[a-z0-9]+$/i.test(path) ? path : path + '/index.html'));
  if (!file.startsWith(root + '/') && !file.startsWith(root + '\\')) { res.writeHead(403).end(); return; }
  try {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp' };
    const content = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream' }).end(content);
  } catch { res.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const candidates = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', puppeteer.executablePath()].filter(Boolean);
const executablePath = candidates.find((path) => existsSync(path));
let browser;
try {
  assert.ok(executablePath, 'Chrome is required for browser chat tests');
  browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const problems = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', (request) => request.url().startsWith(base + '/') ? request.continue() : request.abort());

  const load = async (path = '/programs') => {
    await page.goto(base + path, { waitUntil: 'load' });
    await page.waitForSelector('#school-chat:not([hidden])');
  };
  const show = async (path) => { await load(path); await page.click('#school-chat > button'); };
  const send = async (question) => { await page.type('#school-chat-question', question); await page.keyboard.press('Enter'); };
  const answered = () => page.waitForFunction(() => !document.querySelector('.school-chat-ask button').disabled);
  const last = () => page.$eval('.school-chat-log > p:last-child', (line) => line.textContent);
  const waitText = (text) => page.waitForFunction((want) => document.querySelector('.school-chat-log').textContent.includes(want), {}, text);
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.className || document.activeElement.tagName);
  const visible = (selector) => page.$eval(selector, (el) => el.checkVisibility());
  const openTour = async () => {
    chat = (res) => stream(res, [{ done: true, answer: 'Yes, please visit.', links: [TOUR, { href: '/admissions', label: 'Admissions' }] }]);
    await show();
    await page.click('.school-chat-starters button:last-child');
    await answered();
    await page.click('.school-chat-log p button');
  };
  // Every run starts from the same fake server and leaves no script errors behind.
  const check = (name, run) => test(name, async () => { reset(); problems.length = 0; await run(); assert.deepEqual(problems, []); });

  await check('one status call on load, starters send a question once and then go away', async () => {
    await show();
    assert.equal(seen.gets, 1);
    assert.equal(await focused(), 'school-chat-question');
    const starters = await page.$$eval('.school-chat-starters button', (list) => list.map((b) => [b.textContent, b.offsetHeight]));
    assert.deepEqual(starters.map(([text]) => text), ['What does it cost?', 'What are your hours?', 'Is there school on Monday?', 'Can I visit the school?']);
    assert.ok(starters.every(([, height]) => height >= 44));
    await page.click('.school-chat-starters button');
    await answered();
    assert.equal(await page.$('.school-chat-starters'), null);
    assert.equal(await last(), 'Hello.');
    assert.equal(seen.chat.length, 1);
    assert.equal(seen.chat[0].stream, true);
    assert.deepEqual(seen.chat[0].messages, [{ role: 'user', content: 'What does it cost?' }]);
  });

  await check('text appears as it arrives, split anywhere, and the final answer replaces it', async () => {
    let release, finish;
    const first = new Promise((done) => { release = done; });
    const second = new Promise((done) => { finish = done; });
    chat = async (res) => {
      start(res);
      const bytes = Buffer.from('{"text":"Caf\u00e9 "}\n{"text":"<img src=x onerror=alert(1)>"}\n');
      await first;
      for (const [from, to] of [[0, 4], [4, 13], [13, 30], [30, bytes.length]]) { res.write(bytes.subarray(from, to)); await pause(30); }
      await second;
      res.end(JSON.stringify({ done: true, answer: 'Final <b>answer</b>.', links: [
        { href: '//evil.example', label: 'bad' }, { href: 'javascript:alert(1)', label: 'bad' }, { href: '/fees-hours', label: '<i>Fees</i>' }] })); // no newline at the end
    };
    await show();
    await send('Fees?');
    assert.equal(await last(), 'One moment…');
    const dots = () => page.$$eval('.school-chat-dots i', (all) => all.map((dot) => [dot.offsetWidth > 0, getComputedStyle(dot).animationName]));
    assert.deepEqual(await dots(), Array(3).fill([true, 'school-chat-dot']));
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    assert.deepEqual(await dots(), Array(3).fill([true, 'none']), 'the dots stand still for people who asked for less motion');
    await page.emulateMediaFeatures([]);
    release();
    await waitText('Café <img src=x onerror=alert(1)>');
    assert.deepEqual(await page.$eval('.school-chat-log', (log) => [log.getAttribute('aria-busy'), log.lastElementChild.getAttribute('aria-hidden'), log.querySelectorAll('img').length]), ['true', 'true', 0]);
    finish();
    await answered();
    assert.deepEqual(await page.$eval('.school-chat-log', (log) => ({
      busy: log.hasAttribute('aria-busy'), hidden: log.lastElementChild.hasAttribute('aria-hidden'), text: log.lastElementChild.firstChild.data,
      links: [...log.querySelectorAll('a')].map((a) => [a.getAttribute('href'), a.textContent]), html: log.querySelectorAll('b, i, img').length
    })), { busy: false, hidden: false, text: 'Final <b>answer</b>.', links: [['/fees-hours', '<i>Fees</i>']], html: 0 });
    await send('And hours?');
    await answered();
    assert.deepEqual(seen.chat[1].messages.map(({ content }) => content), ['Fees?', 'Final <b>answer</b>.', 'And hours?']);
  });

  for (const [name, reply, expected] of [
    ['a refusal in ordinary JSON', (res) => json(res, 429, { error: 'Too many questions.' }), /^Too many questions\.$/],
    ['an error line', (res) => stream(res, [{ text: 'Half' }, { error: 'Something went wrong.' }]), /^Something went wrong\.$/],
    ['a stream with no final line', (res) => stream(res, [{ text: 'Half an ans' }]), /^Sorry, that didn't go through\. Please call the school at /],
    ['a dropped connection', async (res) => { start(res).write('{"text":"Half"}\n'); await pause(50); res.destroy(); }, /^Sorry, that didn't go through\./],
    ['a web page instead of JSON', (res) => res.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>'), /^Sorry, that didn't go through\./]
  ]) {
    await check(`${name} shows a clear message and stays out of the history`, async () => {
      await show();
      chat = reply;
      await send('First');
      await answered();
      assert.match(await last(), expected);
      chat = (res) => json(res, 200, { answer: 'Plain JSON still works.', links: [] });
      await send('Second');
      await answered();
      assert.equal(await last(), 'Plain JSON still works.');
      assert.deepEqual(seen.chat[1].messages, [{ role: 'user', content: 'Second' }]);
    });
  }

  await check('the conversation follows the answer only while the visitor is at the end', async () => {
    let write;
    chat = (res) => { start(res); write = (line) => res.write(JSON.stringify(line) + '\n'); write({ text: 'line\n'.repeat(60) }); };
    await show();
    await send('Long?');
    await waitText('line');
    const gap = () => page.$eval('.school-chat-log', (log) => log.scrollHeight - log.scrollTop - log.clientHeight);
    assert.ok(await gap() < 2);
    await page.$eval('.school-chat-log', (log) => { log.scrollTop = 0; });
    write({ text: 'more' });
    await waitText('more');
    write({ done: true, answer: 'line\n'.repeat(80), links: [] });
    await answered();
    assert.equal(await page.$eval('.school-chat-log', (log) => log.scrollTop), 0);
  });

  await check('without the tour form the ordinary link stays', async () => {
    status.tour = false;
    chat = (res) => stream(res, [{ done: true, answer: 'Yes.', links: [TOUR] }]);
    await show();
    await send('Visit?');
    await answered();
    assert.equal(await page.$eval('.school-chat-log a', (a) => a.getAttribute('href')), '/schedule-a-tour');
    assert.equal(await page.$('.school-chat-log button'), null);
  });

  await check('tour form: errors, failure keeps the text, one send, confirmation, nothing goes to the AI', async () => {
    await openTour();
    assert.deepEqual(await page.$$eval('.school-chat-log a', (list) => list.map((a) => a.textContent)), ['Admissions']);
    assert.equal(await visible('#school-chat-question'), false);
    assert.equal(await focused(), 'school-chat-tour-name');

    await page.keyboard.press('Enter');
    assert.equal(await focused(), 'school-chat-tour-name');
    const invalid = () => page.$$eval('.school-chat-tour [aria-invalid="true"]', (list) => list.map((el) => {
      const error = document.getElementById(el.getAttribute('aria-describedby').split(' ').at(-1));
      return [el.name, error.checkVisibility() && error.textContent];
    }));
    assert.deepEqual(await invalid(), [['name', 'Please enter your name.'], ['email', 'Please enter an email or a phone number.']]);
    await page.type('#school-chat-tour-name', 'Pat Example');
    assert.deepEqual((await invalid()).map(([name]) => name), ['email']);
    await page.type('#school-chat-tour-phone', '555-0100');
    assert.deepEqual(await invalid(), []);
    await page.keyboard.press('Enter');
    assert.equal(await focused(), 'school-chat-tour-phone');
    assert.deepEqual((await invalid()).map(([name]) => name), ['phone']);
    assert.equal(seen.tour.length, 0);

    await page.type('#school-chat-tour-phone', ' 555 0100');
    await page.type('#school-chat-tour-email', 'pat@example.org');
    await page.type('#school-chat-tour-message', 'SECRET note');
    tour = (res) => json(res, 502, { error: 'The email did not go out.' });
    await page.click('.school-chat-tour [type="submit"]');
    await page.waitForFunction(() => document.querySelector('.school-chat-tour [role="alert"]').textContent === 'The email did not go out.');
    assert.equal(await page.$eval('#school-chat-tour-message', (el) => el.value), 'SECRET note');

    // Going back and closing keep what was typed.
    await page.click('.school-chat-back');
    assert.equal(await focused(), 'school-chat-question');
    await page.click('.school-chat-log p button');
    await page.keyboard.press('Escape');
    assert.equal(await visible('.school-chat-panel'), false);
    await page.click('#school-chat > button');
    assert.equal(await focused(), 'school-chat-tour-name');

    let finish;
    tour = (res) => { finish = () => json(res, 200, { ok: true }); };
    await page.focus('.school-chat-tour [type="submit"]');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await pause(200);
    assert.equal(seen.tour.length, 2); // the failed one and this one
    assert.match(await focused(), /btn-primary/);
    finish();
    await waitText('Your tour request was sent');
    assert.equal(await visible('#school-chat-question'), true);
    assert.match(await page.evaluate(() => document.activeElement.textContent), /^Thank you!/);
    assert.deepEqual(seen.tour[1], { name: 'Pat Example', email: 'pat@example.org', phone: '555-0100 555 0100', childAge: '', when: '', message: 'SECRET note', website: '' });
    assert.equal(await page.$eval('#school-chat-tour-message', (el) => el.value), '');

    await send('Anything else?');
    await answered();
    assert.doesNotMatch(JSON.stringify(seen.chat), /SECRET|Pat|pat@|tour request was sent/);
  });

  await check('tour form: a phone number with an extension is sent, words in it are marked on the field', async () => {
    await openTour();
    await page.type('#school-chat-tour-name', 'Pat Example');
    await page.type('#school-chat-tour-phone', '334-555-0100 after five');
    await page.keyboard.press('Enter');
    assert.equal(await focused(), 'school-chat-tour-phone');
    assert.equal(await visible('#school-chat-tour-phone-error'), true);
    assert.equal(seen.tour.length, 0);
    await page.$eval('#school-chat-tour-phone', (el) => { el.value = ''; });
    await page.type('#school-chat-tour-phone', '334/555-0100 ext 12');
    await page.keyboard.press('Enter');
    await waitText('Your tour request was sent');
    assert.equal(seen.tour[0].phone, '334/555-0100 ext 12');
  });

  await check('a link to a section of the page being read closes the chat and goes there', async () => {
    chat = (res) => stream(res, [{ done: true, answer: 'See the list.', links: [{ href: '/fees-hours#fees-2027-2028', label: '2027-2028 fees' }] }]);
    await page.setViewport({ width: 320, height: 568, isMobile: true, hasTouch: true });
    await show('/fees-hours');
    await send('Fees next year?');
    await answered();
    await page.click('.school-chat-log a');
    await page.waitForFunction(() => location.hash === '#fees-2027-2028' && scrollY > 0);
    assert.equal(await visible('.school-chat-panel'), false);
    assert.equal(await page.evaluate(() => document.getElementById('school-chat').contains(document.activeElement)), false);
    await page.click('#school-chat > button');
    assert.equal(await page.$eval('.school-chat-log > p:last-child', (line) => line.firstChild.data), 'See the list.');
  });

  await check('a phone keyboard never covers the tour field being filled in', async () => {
    const full = { width: 320, height: 568, isMobile: true, hasTouch: true };
    await page.setViewport(full);
    await openTour();
    for (const name of ['name', 'email', 'phone', 'childAge', 'when', 'message']) {
      await page.setViewport(full);
      await page.$eval('.school-chat-tour', (form) => { form.scrollTop = 0; });
      await page.$eval(`#school-chat-tour-${name}`, (el) => { el.scrollIntoView({ block: 'nearest' }); el.focus({ preventScroll: true }); });
      await page.setViewport({ ...full, height: 300 });
      await pause(100);
      const [top, bottom, from, to] = await page.$eval(`#school-chat-tour-${name}`, (el) => [el, el.form].flatMap((box) => { const r = box.getBoundingClientRect(); return [r.top, r.bottom]; }));
      assert.ok(top >= from - 1 && bottom <= to + 1, `${name} at ${top}-${bottom}, form at ${from}-${to}`);
    }
  });

  await check('links are easy to tap, the hint is readable, and large text keeps the tour button in whole words', async () => {
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    chat = (res) => stream(res, [{ done: true, answer: 'Yes.', links: [TOUR, { href: '/admissions', label: 'Admissions' }] }]);
    await show();
    await send('Visit?');
    await answered();
    const tall = await page.$eval('.school-chat-log a', (a) => a.offsetHeight) >= 44;
    const hint = await page.$eval('#school-chat-question', (el) => getComputedStyle(el, '::placeholder').color);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const lines = await page.$eval('.school-chat-log p .btn', (button) => {
      const text = button.firstChild;
      const range = document.createRange();
      return text.data.split(' ').map((word) => { // each word must sit on one line
        range.setStart(text, text.data.indexOf(word));
        range.setEnd(text, text.data.indexOf(word) + word.length);
        return range.getClientRects().length;
      });
    });
    assert.deepEqual({ tall, hint, lines }, { tall: true, hint: 'rgb(71, 85, 105)', lines: [1, 1, 1] });
    assert.ok(await page.$eval('.school-chat-log', (log) => log.scrollWidth <= log.clientWidth));
  });

  await check('no repeated ids beside the contact page form', async () => {
    await load('/contact');
    assert.deepEqual(await page.$$eval('[id]', (list) => list.map((el) => el.id).filter((id, i, all) => all.indexOf(id) !== i)), []);
  });

  for (const [width, height] of [[320, 568], [390, 844], [1200, 800]]) {
    await check(`fits at ${width}px`, async () => {
      const touch = width < 500;
      await page.setViewport({ width, height, isMobile: touch, hasTouch: touch });
      const shot = async (name) => {
        const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.school-chat-panel, .school-chat-log, .school-chat-tour')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className));
        assert.deepEqual(wide, [], `${name} scrolls sideways`);
        const box = await page.$eval('.school-chat-panel', (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom]; });
        assert.ok(box.every((edge) => edge >= 0), `${name} is off the screen: ${box}`);
        if (process.env.CHAT_SHOTS) await page.screenshot({ path: join(process.env.CHAT_SHOTS, `${width}-${name}.png`) });
      };
      await show();
      if (touch) assert.equal(await focused(), 'school-chat-log'); // no keyboard over the starter questions
      await shot('1-starters');
      assert.ok(await page.$eval('.school-chat-log', (log) => log.scrollHeight <= log.clientHeight), 'every starter question shows without scrolling');
      let finish;
      const { promise: waiting, resolve: started } = Promise.withResolvers();
      chat = (res) => {
        start(res).flushHeaders();
        finish = () => res.end(JSON.stringify({ done: true, answer: 'You can request a tour below. The school will reply with available times.', links: [TOUR, { href: '/admissions', label: 'Admissions' }] }) + '\n');
        started();
      };
      await page.click('.school-chat-starters button:last-child');
      await waiting;
      await waitText('One moment…');
      await shot('2-waiting');
      finish();
      await answered();
      await shot('3-answer');
      await page.click('.school-chat-log p button');
      await shot('4-tour');
      await page.click('.school-chat-tour [type="submit"]');
      await shot('5-tour-errors');
      await page.type('#school-chat-tour-name', 'Pat Example');
      await page.type('#school-chat-tour-email', 'pat@example.org');
      await page.click('.school-chat-tour [type="submit"]');
      await waitText('Your tour request was sent');
      await shot('6-confirmation');
      if (width === 320) {
        // About what an iPhone SE keyboard leaves.
        await page.setViewport({ width, height: 300, isMobile: true, hasTouch: true });
        await page.focus('#school-chat-question');
        await pause(100);
        await shot('7-keyboard');
        assert.ok(await page.$eval('.school-chat-log', (log) => log.clientHeight) >= 100);
      }
    });
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
