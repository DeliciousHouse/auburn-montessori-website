import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('ads.txt names one AdSense account', () => {
  assert.match(read('public/ads.txt'), /^google\.com, pub-\d{16}, DIRECT, f08c47fec0942fa0\r?\n$/);
});

test('ad code may only appear on blog posts, and privacy says so', () => {
  const files = readdirSync(new URL('../src', import.meta.url), { recursive: true })
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => /\.(astro|html|js|jsx|md|mdx|mjs|ts|tsx)$/.test(file) && file !== 'pages/blog/[slug].astro');
  assert.ok(files.length > 10);
  for (const file of files) assert.doesNotMatch(read(`src/${file}`), /adsbygoogle|googlesyndication/, file);
  assert.match(read('src/pages/privacy.astro'), /Google AdSense/);
});
