import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Removed at the owner's request on 2026-12-29. The prices stay in the fee sheet PDF.
test('the fees page has no Meal Plan section', async () => {
  const page = await readFile(new URL('../src/pages/fees-hours.astro', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /<h2[^>]*>\s*Meal Plan/i);
});
