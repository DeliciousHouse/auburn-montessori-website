import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp, createBudget } from '../chat/server.mjs';

test('a single ordinary question cannot exceed the remaining monthly budget', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-budget-'));
  const budget = createBudget(join(dir, 'budget.json'), 5);
  budget.add(4.999);
  const app = createApp({
    knowledge: { system: 'Answer about a fictional school.', links: { '/programs': 'Programs' }, site: { phone: '202-555-0100', email: 'hello@example.test' } },
    budget,
    client: { messages: { create: async () => ({
      usage: { input_tokens: 20000, output_tokens: 0 },
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"answer":"See the programs page.","links":[]}' }]
    }) } }
  });
  t.after(async () => {
    await new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const result = await fetch(`http://127.0.0.1:${app.address().port}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'What programs are offered?' }] })
  });
  await result.json();
  assert.ok(budget.left() >= 0, `HTTP ${result.status}; recorded month spend $${(5 - budget.left()).toFixed(3)} exceeds $5.000 cap`);
});
