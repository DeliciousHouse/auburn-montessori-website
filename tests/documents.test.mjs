import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { inflateSync } from 'node:zlib';

const read = (path) => readFile(new URL(path, import.meta.url));

const pdfStreams = async (name) => {
  const pdf = (await read(`../public/documents/${name}.pdf`)).toString('latin1');
  const streams = [...pdf.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map(([, data]) => {
    try {
      return inflateSync(Buffer.from(data, 'latin1')).toString('latin1');
    } catch {
      return /^BT\s/.test(data) ? data : ''; // a plain text stream, not a picture
    }
  });
  return [pdf, ...streams];
};

// What a PDF says and links to, with words it splits up for letter spacing rejoined.
const joinLetters = (text) => text.replace(/\)\s*-?[\d.]+\s*\(/g, '');
const pdfText = async (name) => joinLetters((await pdfStreams(name)).join('\n'));

const feeRows = ['Annual Meal Plan', 'Monthly tuition', 'Non Refundable Annual Enrollment Fee'];
const handbookHeadings = {
  'Part Time (3 - 4 year old rates)': 'Part Time Rates',
  'Full Time (3 - 4 year old rates)': 'Full Time Rates',
  'K - 3rd Grade': 'Elementary Grades Rates',
};

const handbookFeeTable = ([, ...streams], programs) => {
  for (const stream of streams) {
    // shortcut: the handbook exporter clips each cell separately; revisit after a PDF layout/export change.
    const cells = joinLetters(stream).split(/\bq\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+re\s+W\s+n\b/);
    if (cells.length === 1) continue;
    const boxes = [];
    for (let i = 1; i < cells.length; i += 5) {
      const [x, y, width, height] = cells.slice(i, i + 4).map(Number);
      const content = cells[i + 4];
      const text = [...content.matchAll(/\(([^()]*)\)\s*(?:Tj|\]\s*TJ)\b/g)]
        .map(([, literal]) => literal).join('').trim().replace(/ +/g, ' ');
      boxes.push({ x, y, width, height, text, content });
    }
    if (!boxes.some(({ text }) => text.startsWith('Part Time Rates '))) continue;
    const headings = programs.map(({ name }) => {
      const heading = boxes.filter(({ text }) => text.startsWith(`${handbookHeadings[name]} `));
      assert.equal(heading.length, 1, `${name}: expected one fee column heading`);
      return heading[0];
    });
    return feeRows.map((label) => {
      const labels = boxes.filter(({ text }) => text === label);
      assert.equal(labels.length, 1, `expected one ${label} row`);
      const row = labels[0];
      return headings.map((column) => {
        const matches = boxes.filter(({ x, y }) => x >= column.x && x < column.x + column.width && y === row.y);
        assert.equal(matches.length, 1, `${label}: expected one cell at x=${column.x}`);
        // A literal only counts if its text origin is inside the visible fee cell.
        const cell = matches[0];
        const price = cell.content.match(/\b1 0 0 1\s+([\d.]+)\s+([\d.]+)\s+cm\s+BT\s+[\d.]+ 0 0 [\d.]+ 0 0 Tm\s+\/\w+ 1 Tf\s+\((\$[^()]*)\)\s+Tj\b/);
        assert.ok(price && +price[1] >= cell.x && +price[1] < cell.x + cell.width
          && +price[2] >= cell.y && +price[2] < cell.y + cell.height, `${label}: missing visible price at x=${column.x}`);
        assert.equal(cell.text, price[3], `${label}: expected only the price at x=${column.x}`);
        return price[3];
      });
    });
  }

  // The regression fixture draws each row as one line with spaces between columns.
  for (const stream of streams) {
    const rows = [...stream.matchAll(/\(([^()]+)\)\s*Tj\s+T\*/g)]
      .map(([, row]) => row.split(/ {2,}/));
    const header = rows.findIndex((row) => programs.every(({ name }, i) => row[i] === name)
      && row.length === programs.length);
    if (header !== -1) return rows.slice(header + 1, header + 1 + feeRows.length);
  }
  assert.fail('missing handbook fee table');
};

// Not assert.match: when that fails, it prints the whole PDF.
const has = (text, pattern) => assert.ok(pattern.test(text), `missing ${pattern}`);
const lacks = (text, pattern) => assert.ok(!pattern.test(text), `outdated: ${text.match(pattern)?.[0]}`);

test('the parent handbook quotes the same fees as the Fees page', async () => {
  const { programs } = JSON.parse(await read('../src/data/fees-hours.json'));
  const rows = handbookFeeTable(await pdfStreams('parent-handbook'), programs);
  assert.equal(rows.length, feeRows.length);
  for (const row of rows) assert.equal(row.length, programs.length);
  for (const [column, { name, monthlyTuition, annualEnrollmentFee, mealPlanOptions }] of programs.entries()) {
    const mealPlan = Math.max(...mealPlanOptions.map((option) => option.amountPerYear)); // before the pay-in-full discount
    const prices = [`$${mealPlan.toLocaleString('en-US')}/year`, `$${monthlyTuition}/mth`, `$${annualEnrollmentFee}/year`];
    for (const [row, price] of prices.entries()) {
      assert.equal(rows[row][column], price, `${name}: ${feeRows[row]}`);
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
