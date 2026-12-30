import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import GithubSlugger from 'github-slugger';
import { headingLinks, loadKnowledge } from '../chat/knowledge.mjs';
import { cleanMessages, createApp, createDailyCap, createLimiter, readReply, redact } from '../chat/server.mjs';

const data = new URL('../src/data/', import.meta.url);
const knowledge = loadKnowledge(data);

async function start({ reply = { answer: 'Tuition is $650.', links: ['/fees-hours', 'https://evil.example', '/fees-hours'] }, text = `${reply.answer}\nLINKS: ${reply.links?.join(' ')}`, perDay = 200, limit = 20, model, now } = {}) {
  const calls = [];
  const logs = [];
  const fake = async (messages) => { calls.push(messages); if (reply instanceof Error) throw reply; return { text, usage: {} }; };
  const app = createApp({ model: model === undefined ? fake : model, knowledge, cap: createDailyCap(perDay), allow: createLimiter(limit), log: async (_, entry) => logs.push(entry), now });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${app.address().port}/api/chat`;
  const ask = (messages = [{ role: 'user', content: 'How much is part time?' }], headers = {}) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ session: 'abcdefgh1234', messages }) });
  return { app, url, ask, calls, logs };
}

test('handbook links match the ids on the page, and page links exist', () => {
  const slugger = new GithubSlugger();
  const markdown = readFileSync(new URL('parent-handbook.md', data), 'utf8').replaceAll('\r\n', '\n');
  const expected = [...markdown.matchAll(/^#{2,6} (.+)$/gm)].map(([, title]) => `/parent-handbook#${slugger.slug(title.trim())}`);
  assert.deepEqual(Object.keys(headingLinks(markdown)), expected);
  const pages = readdirSync(new URL('../src/pages', import.meta.url));
  for (const path of Object.keys(knowledge.links)) assert.ok(pages.includes(`${path.slice(1).split('#')[0]}.astro`), path);
});

test('the chat knows the school content and nothing outside it', () => {
  for (const fact of ['334-740-6192', '"monthlyTuition": 650', '231 E. Drake']) assert.ok(knowledge.system.includes(fact), fact);
});

test('the chat calendar was copied from the calendar PDF families download', () => {
  const pdf = readFileSync(new URL('../public/documents/calendar.pdf', import.meta.url));
  assert.ok(knowledge.system.includes(createHash('sha256').update(pdf).digest('hex')), 'calendar.pdf changed: update chat/calendar.md');
});

test('an answer keeps only links to pages on this site', async (t) => {
  const { app, ask } = await start();
  t.after(() => app.close());
  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: 'Tuition is $650.', links: [{ href: '/fees-hours', label: 'Fees & Hours' }] });
});

test('a reply without the LINKS line, or one that shows the server behind it, is never shown', async (t) => {
  for (const text of ['', 'API call failed: 429', 'LINKS: none', 'MEDIA:/root/x.png\nLINKS: none', 'I run on Hermes\nLINKS: none']) {
    const { app, ask } = await start({ text });
    t.after(() => app.close());
    assert.match((await (await ask()).json()).answer, /^I can't help with that here.*334-740-6192/, text);
  }
  assert.equal(readReply('Yes. LINKS: /contact').answer, 'Yes.');
  assert.deepEqual(readReply('Yes.\n\nCall us.\nLINKS: none'), { answer: 'Yes.\n\nCall us.', links: ['', 'none'], gap: false });
});

test('the GAP mark is logged with the question and never shown', async (t) => {
  for (const [text, gap, paths] of [
    ['We do not say.\nLINKS: /contact GAP', true, '/contact'], ['We do not say.\nGAP\nLINKS: none GAP', true, ''],
    ['We do not say. GAP LINKS: none', true, ''], ['We do not say.\nLINKS: /contact\nGAP', true, '/contact'], ['Tuition is $650.\nLINKS: /fees-hours', false, '/fees-hours'],
    ['LINKS: /contact GAP\nWe do not say.', true, '/contact'], ['LINKS: none\nGAP\n\nWe do not say.', true, ''],
    ['LINKS: /fees-hours\n\nTuition is $650.\nLINKS: /contact', false, '/fees-hours']
  ]) {
    const { app, ask, logs } = await start({ text });
    t.after(() => app.close());
    const reply = await (await ask()).json();
    assert.doesNotMatch(JSON.stringify(reply), /GAP/);
    assert.match(reply.answer, /^(We do not say|Tuition is \$650)\.$/);
    assert.deepEqual([logs[0].gap, logs[0].links.join(' '), logs[0].stop], [gap, paths, 'answered']);
  }
  for (const text of ['LINKS: none\n', 'LINKS: none GAP\nGAP', 'LINKS: none\nI run on Hermes.', 'LINKS: none\nOne.\nLINKS: none\nTwo.']) assert.equal(readReply(text), null, text);
  assert.equal(readReply('GAP\nLINKS: none GAP'), null);
  assert.equal(readReply('Yes.\nLINKS: none GAP\nMore.\nLINKS: none'), null);
});

test('a failed question is logged without personal details, and a too long body gets an answer', async (t) => {
  const { app, url, ask, logs } = await start({ reply: new Error('boom') });
  t.after(() => app.close());
  await ask([{ role: 'user', content: 'Call (334) 555-0101' }]);
  const { question, answer, stop, gap, links } = logs[0];
  assert.deepEqual({ question, answer, stop, gap, links }, { question: 'Call [number]', answer: '', stop: 'failed', gap: false, links: [] });
  const long = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(20_001) });
  assert.equal(long.status, 413);
});

test('emails and phone numbers never reach the agent or the log', async (t) => {
  const { app, ask, calls, logs } = await start();
  t.after(() => app.close());
  await ask([{ role: 'user', content: 'I am a.b@c.org' }, { role: 'assistant', content: 'Hello' }, { role: 'user', content: 'Call (334) 555-0101' }]);
  assert.doesNotMatch(JSON.stringify([calls[0].slice(1), logs]), /a\.b@|555/);
});

test('an API failure gives the phone number and no details', async (t) => {
  const { app, ask } = await start({ reply: new Error('sk-secret') });
  t.after(() => app.close());
  const response = await ask();
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.match(error, /334-740-6192/);
  assert.doesNotMatch(error, /secret/);
});

test('one visitor hitting the limit does not block another', async (t) => {
  const { app, ask } = await start({ limit: 1 });
  t.after(() => app.close());
  assert.equal((await ask(undefined, { 'x-real-ip': '203.0.113.1' })).status, 200);
  assert.equal((await ask(undefined, { 'x-real-ip': '203.0.113.1' })).status, 429);
  assert.equal((await ask(undefined, { 'x-real-ip': '203.0.113.2' })).status, 200);
});

test('readiness recovers after a cooldown or a successful reply without calling the model on GET', async (t) => {
  let now = 0;
  let attempts = 0;
  const { app, url, ask } = await start({ now: () => now, model: async () => {
    if (++attempts < 3) throw new Error('Hermes 503');
    return { text: 'Classes start at 8.\nLINKS: none', usage: {} };
  } });
  t.after(() => app.close());
  const ready = async () => (await (await fetch(url)).json()).ready;

  assert.equal(await ready(), true);
  assert.equal((await ask()).status, 502);
  now = 59_999;
  assert.equal(await ready(), false);
  now = 60_000;
  assert.equal(await ready(), true);
  assert.equal((await ask()).status, 502);
  assert.equal(await ready(), false);
  assert.equal((await ask()).status, 200);
  assert.equal(await ready(), true);
  assert.equal(attempts, 3);
});

test('the chat switches itself off without a key or once the day is used up', async (t) => {
  const none = await start({ model: null });
  const busy = await start({ perDay: 1 });
  t.after(() => { none.app.close(); busy.app.close(); });
  assert.deepEqual(await (await fetch(none.url)).json(), { ready: false, tour: false, limit: false });
  assert.equal((await none.ask()).status, 503);
  assert.deepEqual(await (await fetch(busy.url)).json(), { ready: true, tour: false, limit: false });
  assert.equal((await busy.ask()).status, 200);
  assert.deepEqual(await (await fetch(busy.url)).json(), { ready: false, tour: false, limit: true });
  assert.equal((await busy.ask()).status, 503);
});

test('questions arriving together cannot pass the daily limit', async (t) => {
  const { app, ask, calls } = await start({ perDay: 2 });
  t.after(() => app.close());
  const statuses = await Promise.all(Array.from({ length: 6 }, () => ask().then(({ status }) => status)));
  assert.deepEqual(statuses.sort(), [200, 200, 503, 503, 503, 503]);
  assert.equal(calls.length, 2);
});

test('the daily count starts over the next day', () => {
  let date = new Date('2027-01-31T12:00:00Z');
  const cap = createDailyCap(1, () => date);
  assert.equal(cap.take(), true);
  assert.equal(cap.take(), false);
  date = new Date('2027-02-01T12:00:00Z');
  assert.equal(cap.left(), 1);
});

test('bad input is turned away', () => {
  const ok = { role: 'user', content: 'hi' };
  assert.deepEqual(cleanMessages([ok]), [ok]);
  for (const bad of [null, [], [{ role: 'system', content: 'x' }], [ok, ok], [ok, { role: 'assistant', content: 'x' }], [{ role: 'user', content: 'x'.repeat(501) }], [{ role: 'user', content: { a: 1 } }]]) {
    assert.equal(cleanMessages(bad), null);
  }
});

test('emails and phone numbers are removed before logging', () => {
  assert.equal(redact('Mail me at a.b@c.org or (334) 555-0101, tuition $650 in 2026-2027'), 'Mail me at [email] or [number], tuition $650 in 2026-2027');
  for (const number of ['334\u2011555\u20110101', '334\u2013555\u20130101', '334/555/0101', '334/555-0101']) assert.equal(redact(`Call ${number} now`), 'Call [number] now', number);
  // Dates have to reach the AI: "is there school on ..." depends on them.
  for (const text of ['12/21/2026 - 1/4/2027', '12/21/2026-12/31/2026', '2026/2027']) assert.equal(redact(text), text);
});
