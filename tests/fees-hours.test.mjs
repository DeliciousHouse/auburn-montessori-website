import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

// These yearly amounts pay for lunches and snacks. "Payment Plan" reads like tuition.
test('the fees page names the meal plan the way the fee sheet does', async () => {
  const { programs } = JSON.parse(await read('../src/data/fees-hours.json'));
  for (const { name, mealPlanOptions } of programs) assert.ok(mealPlanOptions?.length, name);

  const page = await read('../src/pages/fees-hours.astro');
  assert.match(page, />Meal Plan<\/h2>\s*<p[^>]*>\{fees\.mealProvider\}/);
  assert.match(page, /<caption[^>]*>Meal plan options/);
});
