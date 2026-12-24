import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const root = new URL('../', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

test('llms.txt is Markdown whose facts and links match the site', async () => {
  const llms = await read('public/llms.txt');
  const { phone, email, address } = JSON.parse(await read('src/data/site.json'));

  assert.match(llms, /^# \S/, 'llms.txt must start with a "# Title" line');
  for (const fact of [phone, email, address.street, address.postalCode]) {
    assert.ok(llms.includes(fact), `llms.txt is missing "${fact}" from site.json`);
  }

  const links = [...llms.matchAll(/\]\(([^)]+)\)/g)].map((match) => new URL(match[1]));
  assert.ok(links.length > 0, 'llms.txt has no Markdown links');
  for (const { origin, pathname } of links) {
    assert.equal(origin, 'https://auburnmontessori.org');
    const file = pathname.endsWith('/')
      ? `src/pages${pathname.slice(0, -1) || '/index'}.astro`
      : `public${pathname}`;
    assert.ok(existsSync(new URL(file, root)), `llms.txt links to ${pathname}, but ${file} does not exist`);
  }
});

test('hero slides keep the native figure role', async () => {
  // A <figure> with a <figcaption> may not take another role (axe: aria-allowed-role).
  assert.doesNotMatch(await read('src/components/HeroSlideshow.astro'), /<figure[^>]*\srole=/);
});

test('the page check fails when the sitemap lists no pages', async () => {
  const server = createServer((_, response) => response.end('<urlset></urlset>')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const script = fileURLToPath(new URL('scripts/check-agentic-browsing.mjs', root));
    await assert.rejects(
      promisify(execFile)(process.execPath, [script, `http://127.0.0.1:${server.address().port}`]),
      /lists no pages/
    );
  } finally {
    server.close();
  }
});
