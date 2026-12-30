import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const original = execFileSync('git', ['show', 'HEAD:tests/ads.test.mjs']);
function fixture(t) {
  const root = mkdtempSync(join(process.cwd(), 'review-ads-fixture-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const dir of ['tests', 'public', 'src/pages']) mkdirSync(join(root, dir), { recursive: true });
  const put = (path, text) => writeFileSync(join(root, path), text);
  put('tests/ads.test.mjs', original);
  for (let i = 0; i < 11; i++) put(`src/pages/synthetic${i}.astro`, '<p>Sample</p>');
  put('src/pages/privacy.astro', '<p>Google AdSense</p>');
  const record = 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0';
  put('public/ads.txt', record + '\n');
  function run() {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test-reporter=tap', '--test', join(root, 'tests/ads.test.mjs')], { encoding: 'utf8', env });
    assert.ifError(result.error);
    assert.match(result.stdout, /^# tests 2\s*$/m, result.stdout + result.stderr);
    return result;
  }
  return { put, run, record };
}

test('ads guard rejects the same marker on both Astro pages and TypeScript endpoints', (t) => {
  const { put, run } = fixture(t);
  assert.equal(run().status, 0);
  put('src/pages/control.astro', '<script>globalThis.adsbygoogle = []</script>');
  const control = run();
  assert.equal(control.status, 1);
  assert.match(control.stdout, /control\.astro/);
  put('src/pages/control.astro', '<p>Sample</p>');
  put('src/pages/non-blog.ts', `export const GET = () => new Response('<script>globalThis.adsbygoogle = []</script>', { headers: { 'Content-Type': 'text/html' } });`);
  const endpoint = run();
  assert.equal(endpoint.status, 1, endpoint.stdout);
  assert.match(endpoint.stdout, /non-blog\.ts/);
});

test('ads.txt assertion accepts a standard CRLF checkout', (t) => {
  const { put, run, record } = fixture(t);
  assert.equal(run().status, 0);
  put('public/ads.txt', record + '\r\n');
  const crlf = run();
  assert.equal(crlf.status, 0, crlf.stdout);
});
