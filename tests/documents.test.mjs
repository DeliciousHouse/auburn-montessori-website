import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { inflateSync } from 'node:zlib';

const read = (path) => readFile(new URL(path, import.meta.url));

// What a PDF says and links to: the file itself plus its unpacked streams, with words it splits up for letter spacing rejoined.
const pdfText = async (name) => {
  const pdf = (await read(`../public/documents/${name}.pdf`)).toString('latin1');
  const streams = [...pdf.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map(([, data]) => {
    try {
      return inflateSync(Buffer.from(data, 'latin1')).toString('latin1');
    } catch {
      return ''; // a picture, not text
    }
  });
  return [pdf, ...streams].join('\n').replace(/\)\s*-?[\d.]+\s*\(/g, '');
};

// Not assert.match: when that fails, it prints the whole PDF.
const has = (text, pattern) => assert.ok(pattern.test(text), `missing ${pattern}`);
const lacks = (text, pattern) => assert.ok(!pattern.test(text), `outdated: ${text.match(pattern)?.[0]}`);

test('the parent handbook quotes the same fees as the Fees page', async () => {
  const handbook = await pdfText('parent-handbook');
  const { programs } = JSON.parse(await read('../src/data/fees-hours.json'));
  for (const { name, monthlyTuition, annualEnrollmentFee, mealPlanOptions } of programs) {
    const mealPlan = Math.max(...mealPlanOptions.map((option) => option.amountPerYear)); // before the pay-in-full discount
    for (const price of [`$${monthlyTuition}/mth`, `$${annualEnrollmentFee}/year`, `$${mealPlan.toLocaleString('en-US')}/year`]) {
      assert.ok(handbook.includes(price), `${name}: ${price}`);
    }
  }
});

test('the school PDFs send parents to the current website, address and phone', async () => {
  const handbook = await pdfText('parent-handbook');
  const readiness = await pdfText('school-readiness-guidelines');
  const { pdfPath } = JSON.parse(await read('../src/data/fees-hours.json'));
  assert.ok(handbook.includes(`https://auburnmontessori.org${pdfPath}`), `missing the link to ${pdfPath}`);
  has(handbook, /334-740-6192/);
  has(readiness, /231 E\. Drake Ave\., Auburn, AL 36830 +334-740-6192 +auburnmontessori\.org/);

  // Closed sites and last year's forms. The state's pre-admission form still opens from its old upload folder.
  lacks(handbook, /auburnmontessorischool|amstchori\.hubbli|amstch\.hubbli\.com(?!\/wp-content\/uploads\/sites\/121\/2016\/)|209-2513/);
  // The form's template placeholders, and dates that went stale every fall.
  lacks(readiness, /1234 Main|Anytown|example\.com|Aug 31|Oct 30/);
});
