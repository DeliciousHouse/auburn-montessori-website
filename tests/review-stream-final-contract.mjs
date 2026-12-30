import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, readReply } from '../chat/server.mjs';

const sentence = 'Your visit is confirmed for Monday at noon.';
const knowledge = { system: 'School information', links: {}, site: { phone: '555-0100', email: 'school@example.org' } };

test('an upstream reply rejected by the finished-answer check is not shown as a partial answer', async (t) => {
  assert.equal(readReply(sentence), null);
  const server = createApp({ knowledge, log: async () => {}, model: async (_, options) => {
    options?.onText('Your visit is confirmed ');
    options?.onText('for Monday at noon.');
    return { text: sentence, usage: {} };
  } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/chat`;
  const ask = (stream) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream, messages: [{ role: 'user', content: 'Could I visit?' }] }) });
  const plain = await (await ask(false)).json();
  assert.match(plain.answer, /^I can't help with that here/);
  const rows = (await (await ask(true)).text()).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(rows.pop(), { done: true, ...plain });
  assert.deepEqual(rows, [], 'rejected provider text was visible before the same final refusal');
});
