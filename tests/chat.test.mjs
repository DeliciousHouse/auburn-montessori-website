import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import GithubSlugger from 'github-slugger';
import { headingLinks, loadKnowledge } from '../chat/knowledge.mjs';
import { cleanMessages, costOf, createApp, createBudget, createLimiter, redact } from '../chat/server.mjs';

const data = new URL('../src/data/', import.meta.url);
const knowledge = loadKnowledge(data);
const temp = () => join(mkdtempSync(join(tmpdir(), 'chat-')), 'budget.json');
const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 20000, inference_geo: 'global' };

async function start({ reply = { answer: 'Tuition is $650.', links: ['/fees-hours', 'https://evil.example', '/fees-hours'] }, stop = 'end_turn', cap = 5, limit = 20, client, ...rest } = {}) {
  const calls = [];
  const logs = [];
  const fake = { messages: { create: async (body) => { calls.push(body); if (reply instanceof Error) throw reply; return { stop_reason: stop, usage, content: [{ type: 'text', text: JSON.stringify(reply) }] }; } } };
  const app = createApp({ client: client === undefined ? fake : client, knowledge, budget: createBudget(temp(), cap), allow: createLimiter(limit), log: async (_, entry) => logs.push(entry), ...rest });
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
  const { app, ask, calls, logs } = await start();
  t.after(() => app.close());
  const response = await ask();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: 'Tuition is $650.', links: [{ href: '/fees-hours', label: 'Fees & Hours' }] });
  assert.equal(calls[0].tools, undefined);
  assert.equal(logs[0].cost, costOf(usage));
});

test('a refusal, a cut-off or an empty answer sends people to the school', async (t) => {
  for (const options of [{ stop: 'refusal' }, { stop: 'max_tokens' }, { reply: { answer: ' ', links: [] } }]) {
    const { app, ask } = await start(options);
    t.after(() => app.close());
    assert.match((await (await ask()).json()).answer, /334-740-6192/);
  }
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

test('the chat switches itself off without a key or once it cannot cover another call', async (t) => {
  const none = await start({ client: null });
  const spent = await start({ cap: 0.69575 }); // One worst-case request, before actual usage is charged.
  t.after(() => { none.app.close(); spent.app.close(); });
  assert.deepEqual(await (await fetch(none.url)).json(), { ready: false });
  assert.equal((await none.ask()).status, 503);
  assert.deepEqual(await (await fetch(spent.url)).json(), { ready: true });
  assert.equal((await spent.ask()).status, 200);
  assert.deepEqual(await (await fetch(spent.url)).json(), { ready: false });
  assert.equal((await spent.ask()).status, 503);
  assert.equal(spent.calls.length, 1);
});

test('in-flight calls reserve budget on disk before a second request can enter', async (t) => {
  const file = temp();
  const cap = 0.9;
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  let entered;
  const firstEntered = new Promise((resolve) => { entered = resolve; });
  let calls = 0;
  const client = { messages: { create: async () => {
    if (++calls === 1) { entered(); await hold; }
    return { usage, stop_reason: 'refusal' };
  } } };
  const { app, ask, url } = await start({ client, budget: createBudget(file, cap) });
  t.after(() => { release(); app.close(); });
  const pending = ask();
  await firstEntered;
  assert.equal(createBudget(file, cap).left(), 0.20425);
  assert.deepEqual(await (await fetch(url)).json(), { ready: false });
  assert.equal((await ask()).status, 503);
  assert.equal(calls, 1);
  release();
  assert.equal((await pending).status, 200);
  assert.equal(createBudget(file, cap).left(), 0.89965);
  assert.equal((await ask()).status, 200);
  assert.equal(calls, 2);
});

test('a failed provider call leaves its reservation charged after restart', async (t) => {
  const file = temp();
  const { app, ask } = await start({ reply: new Error('timeout'), budget: createBudget(file, 1) });
  t.after(() => app.close());
  assert.equal((await ask()).status, 502);
  assert.equal(createBudget(file, 1).left(), 0.30425);
  assert.equal((await ask()).status, 503);
});

test('a late provider response does not change the new UTC month balance', async (t) => {
  const file = temp();
  let date = new Date('2027-01-31T23:59:59Z');
  const budget = createBudget(file, 1, () => date);
  const client = { messages: { create: async () => {
    date = new Date('2027-02-01T00:00:00Z');
    return { usage, stop_reason: 'refusal' };
  } } };
  const { app, ask } = await start({ client, budget });
  t.after(() => app.close());
  assert.equal((await ask()).status, 200);
  assert.equal(budget.left(), 1);
  assert.equal(createBudget(file, 1, () => date).left(), 1);
});

test('long-context pricing counts cache tokens and US-only inference', () => {
  assert.equal(costOf({ input_tokens: 1, cache_creation_input_tokens: 100000, output_tokens: 100, inference_geo: 'us' }), 0.06902555);
});

test('spending survives a restart and starts over each month', () => {
  const file = temp();
  let date = new Date('2027-01-31T12:00:00Z');
  createBudget(file, 5, () => date).add(4);
  assert.equal(createBudget(file, 5, () => date).left(), 1);
  date = new Date('2027-02-01T12:00:00Z');
  assert.equal(createBudget(file, 5, () => date).left(), 5);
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
});
