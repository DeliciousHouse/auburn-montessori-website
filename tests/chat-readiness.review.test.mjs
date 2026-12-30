import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../chat/server.mjs';

test('readiness is false when the configured answer service is unavailable', async (t) => {
  const app = createApp({
    model: async () => { throw new Error('Hermes 503'); },
    knowledge: { system: 'Synthetic school information', links: {}, site: { phone: '000', email: 'school@example.invalid' } },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.address().port}/api/chat`;
  const post = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'When do classes begin?' }] }),
  });
  assert.equal(post.status, 502);
  const readiness = await (await fetch(url)).json();
  assert.equal(readiness.ready, false, 'GET reports ready after the configured answer service returns 503');
});
