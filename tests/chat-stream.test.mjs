import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp, createHermes, createStreamGuard, readReply, readStream } from '../chat/server.mjs';

const knowledge = { system: 'School information', links: { '/contact': 'Contact' }, site: { phone: '555-0100', email: 'school@example.org' } };
const BAD = /MEDIA:|data:\w+\/|\/root\b|\/var\/|hermes|LINKS|\bGAP\b/i;

const listen = async (t, server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
};

async function start(t, model, options = {}) {
  const logs = [];
  const url = `${await listen(t, createApp({ model, knowledge, log: async (_, entry) => logs.push(entry), ...options }))}/api/chat`;
  const ask = (body = {}, init = {}) => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 'abcdefgh1234', messages: [{ role: 'user', content: 'Hello?' }], stream: true, ...body }), ...init
  });
  return { url, ask, logs, status: async () => (await fetch(url)).json() };
}
const lines = async (response) => (await response.text()).trimEnd().split('\n').map((line) => JSON.parse(line));

const chunk = (content, finish_reason = null, extra = {}) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason }], ...extra })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const REPLY = [chunk('We open '), chunk('at 7:30, très '), chunk('tôt.\nLINKS: '), chunk('/contact')];
const hermes = async (t, handler) => createHermes({ hermesUrl: await listen(t, createServer(handler)), hermesKey: 'test-key' });

test('nothing forbidden is sent early, however the reply is cut into pieces', () => {
  const replies = [
    'Yes, we do.\n\nCall us.\nLINKS: /contact GAP', 'Yes. LINKS: none', 'Yes.LINKS: none GAP', 'Sure.\n**LINKS:** none', 'We do not say.\nGAP\nLINKS: none',
    'See MEDIA:/root/x.png now\nLINKS: none', 'A picture data:image/png;base64,AAAA here\nLINKS: none', 'Files in /root and more\nLINKS: none',
    'Look at /var/lib/x now\nLINKS: none', 'I run on Hermes today\nLINKS: none', 'I am HERMES\nLINKS: none', '  "hermes" is me\nLINKS: none',
    'One.\nLINKS: none GAP\nTwo.\nLINKS: none', 'Links: /contact GAP', 'media:x', 'Yes.\nLINKS none', 'Yes.\nLINKS : none'
  ];
  for (const text of replies) {
    const splits = [[...text]];
    for (let i = 0; i <= text.length; i += 1) for (let j = i; j <= text.length; j += 1) splits.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
    const reply = readReply(text);
    for (const pieces of splits) {
      let shown = '';
      const guard = createStreamGuard((piece) => { shown += piece; assert.doesNotMatch(shown, BAD, JSON.stringify(pieces)); });
      pieces.forEach(guard);
      assert.ok(text.trim().startsWith(shown), JSON.stringify(pieces));
      if (reply && !reply.answer.endsWith('**')) assert.ok(reply.answer.startsWith(shown), JSON.stringify(pieces));
    }
  }
});

test('ordinary text is passed on while it is being written', () => {
  const shown = [];
  const guard = createStreamGuard((piece) => shown.push(piece));
  ['Tuition', ' is $650', ' a month', '.\nLINKS', ': none'].forEach(guard);
  assert.deepEqual(shown, ['Tuition is', ' $650 a', ' month.']);
});

test('the event stream is read correctly wherever the bytes are cut', async () => {
  const usage = { prompt_tokens: 5, completion_tokens: 7 };
  const bytes = new TextEncoder().encode(`: keepalive\r\n\r\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\r\n\r\nevent: hermes.status\ndata: {"choices":[{"delta":{"content":"no"}}]}\n\n${REPLY.join('')}${chunk(null, 'stop', { usage })}${DONE}`);
  const read = async (parts) => {
    let shown = '';
    const result = await readStream(ReadableStream.from(parts), (piece) => { shown += piece; });
    assert.deepEqual(result, { text: 'We open at 7:30, très tôt.\nLINKS: /contact', usage });
    assert.ok(result.text.startsWith(shown) && shown.length > 20);
  };
  for (let i = 0; i <= bytes.length; i += 1) await read([bytes.slice(0, i), bytes.slice(i)]);
  await read(Array.from(bytes, (byte) => Uint8Array.of(byte)));
});

test('a run that fails halfway is a failure, and its error text is not shown', async () => {
  const error = chunk('API call failed: sk-secret and more words');
  for (const body of [
    '', REPLY.join(''), `${REPLY.join('')}${DONE}`, `${error}${chunk(null, 'error')}${DONE}`, `${error}${chunk(null, 'stop', { error: { message: 'x' } })}`,
    `${error}event: error\ndata: {"message":"x"}\n\n`, `${error}data: {broken\n\n`, `${error}data: {"error":{"message":"x"}}\n\n`
  ]) {
    let shown = '';
    await assert.rejects(readStream(ReadableStream.from([new TextEncoder().encode(body)]), (piece) => { shown += piece; }), body);
    assert.doesNotMatch(shown, /secret/);
  }
});

test('a streamed answer arrives in pieces and ends with the same answer as without streaming', async (t) => {
  let sent;
  let more;
  const model = await hermes(t, async (request, response) => {
    sent = JSON.parse(await new Response(request).text());
    if (!sent.stream) return response.end(JSON.stringify({ choices: [{ message: { content: 'We open at 7:30, très tôt.\nLINKS: /contact' } }] }));
    response.write(REPLY[0] + REPLY[1]);
    await new Promise((resolve) => { more = resolve; });
    response.end(REPLY[2] + REPLY[3] + chunk(null, 'stop') + DONE);
  });
  const { ask, logs } = await start(t, model);
  const plain = await (await ask({ stream: false })).json();
  assert.equal(sent.stream, undefined);
  assert.deepEqual(plain, { answer: 'We open at 7:30, très tôt.', links: [{ href: '/contact', label: 'Contact' }] });

  const response = await ask();
  assert.deepEqual(['content-type', 'cache-control', 'x-accel-buffering'].map((name) => response.headers.get(name)), ['application/x-ndjson', 'no-store', 'no']);
  let body = '';
  for await (const piece of response.body.pipeThrough(new TextDecoderStream())) { body += piece; more(); } // the rest is written only after the first piece got here
  const parts = body.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(parts.pop(), { done: true, ...plain });
  assert.ok(parts.length > 0 && parts.every(({ text }) => typeof text === 'string'));
  assert.ok(plain.answer.startsWith(parts.map(({ text }) => text).join('')));
  assert.equal(logs.length, 2);
});

test('a reply that turns bad after good text ends with the standard answer', async (t) => {
  const { ask, logs } = await start(t, async (_, { onText }) => {
    ['I can help. ', 'My files are in /ro', 'ot and more ', 'text.\nLINKS: none'].forEach(onText);
    return { text: 'I can help. My files are in /root and more text.\nLINKS: none', usage: {} };
  });
  const parts = await lines(await ask());
  assert.match(parts.at(-1).answer, /^I can't help with that here/);
  assert.doesNotMatch(JSON.stringify(parts), /root|more/);
  assert.equal(logs[0].stop, 'blocked');
});

test('a model that does not stream still gives one final line, and early rejections stay plain JSON', async (t) => {
  const { ask } = await start(t, async () => ({ text: 'Yes.\nLINKS: none', usage: {} }), { allow: ((n) => () => (n += 1) <= 1)(0) });
  assert.deepEqual(await lines(await ask()), [{ done: true, answer: 'Yes.', links: [] }]);
  for (const [response, status] of [[await ask({ messages: [] }), 400], [await ask(), 429], [await ask({}, { headers: {} }), 415]]) {
    assert.equal(response.status, status);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.ok((await response.json()).error);
  }
});

test('a failure while streaming ends with an error line and hides the chat for a minute', async (t) => {
  let now = 0;
  const model = await hermes(t, (request, response) => { response.write(REPLY[0] + REPLY[1]); setTimeout(() => response.destroy(), 20); });
  const { ask, logs, status } = await start(t, model, { now: () => now });
  const response = await ask();
  assert.equal(response.status, 200);
  const parts = await lines(response);
  assert.deepEqual(Object.keys(parts.at(-1)), ['error']);
  assert.match(parts.at(-1).error, /555-0100/);
  assert.equal(logs[0].stop, 'failed');
  assert.deepEqual(await status(), { ready: false, tour: false, limit: false });
  now = 60_000;
  assert.equal((await status()).ready, true);
});

test('a visitor who leaves stops the model call and does not switch the chat off for others', async (t) => {
  let stopped;
  const upstreamClosed = new Promise((resolve) => { stopped = resolve; });
  const model = await hermes(t, (request, response) => { response.on('close', stopped); response.write(REPLY[0] + REPLY[1]); });
  const { ask, logs, status } = await start(t, model);
  const visitor = new AbortController();
  const response = await ask({}, { signal: visitor.signal });
  await response.body.getReader().read();
  visitor.abort();
  await upstreamClosed;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await status()).ready, true);
  assert.deepEqual(logs, []);
});

test('writing after the visitor left does nothing', async (t) => {
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const { ask, status } = await start(t, async (_, { onText, signal }) => {
    await once(signal, 'abort');
    ['Too ', 'late ', 'now '].forEach(onText);
    finish();
    return { text: 'Too late now\nLINKS: none', usage: {} };
  });
  const visitor = new AbortController();
  await ask({}, { signal: visitor.signal });
  visitor.abort();
  await finished;
  assert.equal((await status()).ready, true);
});
