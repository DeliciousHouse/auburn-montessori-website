import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const dir = new URL('src/content/blog/', root);
const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');

test('links inside blog posts point at pages and handbook sections that exist', async () => {
  const handbook = await readFile(new URL('src/data/parent-handbook.md', root), 'utf8');
  const sections = [...handbook.matchAll(/^#{2,3} (.+)$/gm)].map(([, heading]) => slug(heading));
  const posts = (await readdir(dir)).filter((name) => name.endsWith('.md'));
  assert.ok(posts.length > 0, 'the blog has no posts');
  for (const name of posts) {
    for (const [, href] of (await readFile(new URL(name, dir), 'utf8')).matchAll(/\]\((\/[^)]*)\)/g)) {
      const [path, hash] = href.split('#');
      const file = path.startsWith('/blog/') ? `src/content${path}.md` : `src/pages${path}.astro`;
      assert.ok(existsSync(new URL(file, root)), `${name} links to ${path}, which does not exist`);
      if (path === '/parent-handbook' && hash) {
        assert.ok(sections.includes(hash), `${name} links to a missing handbook section: #${hash}`);
      }
    }
  }
});
