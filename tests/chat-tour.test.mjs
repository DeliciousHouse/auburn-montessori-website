import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanTour, createApp, createDailyCap, createTour } from '../chat/server.mjs';

const knowledge = { system: 'School information', links: {}, site: { phone: '555-0100', email: 'school@example.org' } };
const config = { resendKey: 'test-key', from: 'Website <website@example.org>' };
const parent = { name: 'Pat Example', email: 'pat@example.org', phone: '(334) 555-0101', childAge: '3', when: 'Monday', message: 'Hello\nthere' };

async function start(t, { status = 200, options = {}, settings = config, contact = { email: 'staff@example.org', phone: '+13345550100' } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-tour-'));
  const file = join(dir, 'contact.json');
  if (contact) await writeFile(file, JSON.stringify(contact));
  const sent = [];
  const logs = [];
  const post = async (url, init) => { sent.push({ url, ...init, body: JSON.parse(init.body) }); return new Response('{}', { status }); };
  const app = createApp({ model: async () => { throw new Error('the AI must not be asked'); }, knowledge, log: async (_, entry) => logs.push(entry), tour: createTour(settings, file, post), ...options });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => { app.closeAllConnections(); app.close(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.address().port}`;
  const request = (body = parent, headers = {}) => fetch(`${base}/api/tour`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { base, file, sent, logs, request, status: async () => (await fetch(`${base}/api/chat`)).json() };
}

test('a tour request is one plain-text email to the staff and leaves nothing personal in the log', async (t) => {
  const { sent, logs, request, status } = await start(t);
  assert.equal((await status()).tour, true);
  const response = await request();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(sent.length, 1);
  const [{ url, headers, body }] = sent;
  assert.equal(url, 'https://api.resend.com/emails');
  assert.equal(headers.authorization, 'Bearer test-key');
  assert.ok(headers['user-agent']);
  assert.deepEqual(Object.keys(body).sort(), ['from', 'reply_to', 'subject', 'text', 'to']);
  assert.deepEqual([body.from, body.to, body.reply_to], [config.from, ['staff@example.org'], 'pat@example.org']);
  for (const value of Object.values(parent)) assert.ok(body.text.includes(value), value);
  assert.deepEqual(Object.keys(logs[0]).sort(), ['start', 'tour']);
  assert.equal(logs[0].tour, 'sent');
});

test('typed text cannot reach a header or add a line to a one-line field', async (t) => {
  const { sent, request } = await start(t);
  assert.equal((await request({ name: 'Pat\r\nBcc: x@example.org\u0000\u202e', phone: '334-555-0101', when: 'Mon\nEmail: y@example.org' })).status, 200);
  const { text, ...headers } = sent[0].body;
  assert.doesNotMatch(JSON.stringify(headers), /Pat|Bcc|x@/);
  assert.ok(!('reply_to' in headers));
  assert.match(text, /^Name: Pat Bcc: x@example\.org$/m);
  assert.equal(text.match(/^Email:/gm).length, 1);
});

test('only usable requests are accepted', () => {
  const ok = (change) => assert.ok(cleanTour({ ...parent, ...change }).fields, JSON.stringify(change));
  const bad = (change) => assert.ok(cleanTour({ ...parent, ...change }).problem, JSON.stringify(change));
  for (const change of [{ email: '' }, { phone: undefined }, { email: "o'pat+tour@mail.example.org" }, { phone: '+44 20 7946 0958' }, { phone: '334-555-0101 ext 2' }, { phone: '(334) 555-0101, ext. 12' }, { phone: '334/555-0101x12' }, { phone: '334\u2013555\u20130101' }, { name: 'x'.repeat(100) }, { message: 'x'.repeat(1000) }]) ok(change);
  for (const email of ['x', 'a@b', 'a b@example.org', 'a@example.org, b@example.org', 'a@example.org\nBcc: b@example.org', '<a@example.org>', '"a"@example.org', 'a..b@example.org', `${'a'.repeat(250)}@example.org`, 'é@example.org']) bad({ email });
  for (const phone of ['555-0101', '1'.repeat(16), '334-555-0101 call after 5', 'https://3345550101', '٣٣٤٥٥٥٠١٠١']) bad({ phone });
  for (const change of [{ name: '' }, { name: ' \n ' }, { name: { a: 1 } }, { name: 'x'.repeat(101) }, { email: '', phone: '' }, { childAge: 'x'.repeat(41) }, { when: 'x'.repeat(201) }, { message: 'x'.repeat(1001) }]) bad(change);
  for (const input of [null, 'x', 1, []]) assert.ok(cleanTour(input).problem);
});

test('a filled hidden field gets a yes and sends nothing', async (t) => {
  const { sent, logs, request } = await start(t);
  assert.deepEqual(await (await request({ ...parent, website: 'https://spam.example' })).json(), { ok: true });
  assert.deepEqual([sent, logs], [[], []]);
});

test('bad requests and mail failures give the phone number and no details', async (t) => {
  const errors = [];
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const { base, logs, request, status } = await start(t, { status: 422 });
  for (const [response, code] of [
    [await fetch(`${base}/api/tour`), 405], [await request(parent, { 'content-type': 'text/plain' }), 415], [await request('{'), 400],
    [await request('null'), 400], [await request({}), 400], [await request('x'.repeat(20_001)), 413], [await request(), 502]
  ]) {
    assert.equal(response.status, code);
    assert.match((await response.json()).error, /555-0100.*school@example\.org/);
  }
  assert.equal(logs.length, 1);
  assert.equal(logs[0].tour, 'failed');
  assert.deepEqual(errors, ['tour Resend 422']);
  assert.equal((await status()).ready, true);
});

test('tour limits are separate from question limits', async (t) => {
  const { sent, request, status } = await start(t, { options: { tourCap: createDailyCap(4), cap: createDailyCap(0), model: null } });
  const from = (address) => request(parent, { 'x-real-ip': address }).then((response) => response.status);
  assert.deepEqual([await from('203.0.113.1'), await from('203.0.113.1'), await from('203.0.113.1'), await from('203.0.113.1')], [200, 200, 200, 429]);
  assert.equal(await from('203.0.113.2'), 200);
  assert.equal((await status()).tour, false);
  assert.equal(await from('203.0.113.3'), 503);
  assert.equal(sent.length, 4);
});

test('the form is off without a mail key or a valid contact file, and a repaired file needs no restart', async (t) => {
  for (const settings of [undefined, {}, { resendKey: 'x' }, { resendKey: ' ', from: 'a@example.org' }]) assert.equal(createTour(settings, 'x'), null);
  const { file, request, status } = await start(t, { contact: null });
  assert.equal((await status()).tour, false);
  assert.equal((await request()).status, 503);
  for (const text of ['', 'null', '{"email":"a@example.org\\nBcc: b@example.org"}', '{"email":["a@example.org"]}']) {
    await writeFile(file, text);
    assert.equal((await status()).tour, false, text);
  }
  await writeFile(file, '{"email":"staff@example.org","phone":"+13345550100"}');
  assert.equal((await status()).tour, true);
  assert.equal((await request()).status, 200);
});

test('Langfuse gets the tour as a bare fact and each question with its gap and links', async (t) => {
  const spans = [];
  const langfuse = createServer(async (request, response) => {
    spans.push(JSON.parse(await new Response(request).text()).resourceSpans[0].scopeSpans[0].spans[0]);
    response.end('{}');
    langfuse.emit('span');
  });
  await new Promise((resolve) => langfuse.listen(0, '127.0.0.1', resolve));
  t.after(() => { langfuse.closeAllConnections(); langfuse.close(); });
  const { base, request } = await start(t, { options: {
    log: undefined, langfuse: { baseUrl: `http://127.0.0.1:${langfuse.address().port}`, publicKey: 'pk', secretKey: 'sk' },
    knowledge: { ...knowledge, links: { '/a': 'A', '/b': 'B' } }, model: async () => ({ text: 'Not sure.\nLINKS: /a /b GAP', usage: {} })
  } });
  const attributes = ({ attributes: list }) => Object.fromEntries(list.map(({ key, value }) => [key.replace('langfuse.observation.', ''), value.stringValue]));

  let logged = once(langfuse, 'span');
  await request();
  await logged;
  assert.equal(spans[0].name, 'tour-request');
  assert.equal(attributes(spans[0])['metadata.result'], 'sent');
  assert.doesNotMatch(JSON.stringify(spans[0]), /Pat|pat@|555|Hello|staff@/);

  logged = once(langfuse, 'span');
  await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: 'healthcheck-1', messages: [{ role: 'user', content: 'Hi' }] }) });
  await logged;
  const entry = attributes(spans[1]);
  assert.deepEqual([spans[1].name, entry['metadata.gap'], entry['metadata.links'], entry['metadata.stop_reason']], ['school-chat', 'true', '/a /b', 'answered']);
});

test('the server passes tour requests on and streams answers without holding them back', async () => {
  const nginx = await readFile(new URL('../nginx.conf', import.meta.url), 'utf8');
  assert.match(nginx, /location = \/api\/tour \{/);
  assert.match(nginx, /location = \/api\/chat \{[^}]*proxy_buffering off;[^}]*proxy_pass_header X-Accel-Buffering;/);
  const compose = (await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  assert.match(compose, /target: \/run\/contact\/inquiry-contact\.json\n\s+read_only: true\n\s+bind:\n\s+create_host_path: false/);
});
