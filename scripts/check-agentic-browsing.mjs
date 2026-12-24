import assert from 'node:assert/strict';
import lighthouse from 'lighthouse';
import puppeteer from 'puppeteer';

// Scores every page in the sitemap on the Agentic Browsing checks that PageSpeed shows.
// Run against astro preview or the deployed site. Uses the existing Lighthouse and Puppeteer dependencies.
const base = process.argv[2] ?? 'http://127.0.0.1:4321';
const sitemap = await fetch(new URL('/sitemap-0.xml', base));
assert.equal(sitemap.status, 200, '/sitemap-0.xml');
const routes = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => new URL(loc).pathname);
assert.ok(routes.length > 0, '/sitemap-0.xml lists no pages');

const failed = [];
const browser = await puppeteer.launch({ headless: true });
try {
  const port = Number(new URL(browser.wsEndpoint()).port);
  for (const route of routes) {
    const { lhr } = await lighthouse(new URL(route, base).href, {
      port,
      onlyCategories: ['agentic-browsing'],
      logLevel: 'error'
    });
    // An audit that errored has no score. Keep it, so it counts as a failure.
    const scored = lhr.categories['agentic-browsing'].auditRefs
      .map(({ id }) => lhr.audits[id])
      .filter(({ scoreDisplayMode }) => !['notApplicable', 'informative', 'manual'].includes(scoreDisplayMode));
    const failures = scored.filter(({ score }) => score !== 1);
    console.log(`${scored.length - failures.length}/${scored.length} ${route}`);
    if (lhr.runtimeError) console.log(`  ${lhr.runtimeError.message}`);
    for (const { id, errorMessage, details } of failures) {
      console.log(`  ${id}: ${errorMessage ?? JSON.stringify(details?.items ?? [])}`);
    }
    if (lhr.runtimeError || scored.length === 0 || failures.length > 0) failed.push(route);
  }
  assert.deepEqual(failed, [], 'pages that fail an Agentic Browsing check');
  console.log(`PASS: ${routes.length} pages`);
} finally {
  await browser.close();
}
