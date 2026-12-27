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

const feeRows = ['Full Meal Plan $50', 'Monthly tuition', 'Annual Enrollment Fee'];
const handbookHeadings = {
  'Part Time (3 - 4 year old rates)': 'Part Time 3 - 4 year old Rates',
  'Full Time (3 - 4 year old rates)': 'Full Time 3 - 4 year old Rates',
  'K - 3rd Grade': 'K - 3 rd Grade Rates',
};
const dollars = (amount) => `$${amount.toLocaleString('en-US')}`;

const handbookFeeTable = ([, ...streams], programs) => {
  for (const stream of streams) {
    // shortcut: Pages clips each table cell separately; revisit after a PDF layout/export change.
    const cells = joinLetters(stream).split(/\s([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+re\s+W\s+n\b/);
    const boxes = [];
    for (let i = 1; i < cells.length; i += 5) {
      const [x, y, width, height] = cells.slice(i, i + 4).map(Number);
      const content = cells[i + 4];
      const text = [...content.matchAll(/\(((?:\\.|[^\\()])*)\)\s*(?:Tj|\]\s*TJ)/g)]
        .map(([, literal]) => literal).join('').trim().replace(/\s+/g, ' ');
      boxes.push({ x, y, width, height, text, content });
    }
    if (!boxes.some(({ text }) => text.startsWith('Part Time 3 - 4 year old Rates '))) continue;
    const columns = programs.map(({ name, hours }) => {
      const heading = boxes.filter(({ text }) => text.startsWith(`${handbookHeadings[name]} `));
      assert.equal(heading.length, 1, `${name}: expected one fee column heading`);
      assert.ok(heading[0].text.endsWith(hours), `${name}: expected the hours ${hours}`);
      return heading[0];
    });
    const rowCells = (label) => {
      const labels = boxes.filter(({ text }) => text.startsWith(label));
      assert.equal(labels.length, 1, `expected one ${label} row`);
      return columns.map((column) => {
        // The two full-day programs share one meal plan cell.
        const middle = column.x + column.width / 2;
        const matches = boxes.filter(({ x, y, width }) => y === labels[0].y && x < middle && middle < x + width);
        assert.equal(matches.length, 1, `${label}: expected one cell at x=${column.x}`);
        const [cell] = matches;
        // Text only counts if it starts inside the visible cell.
        const starts = [...cell.content.matchAll(/\b1 0 0 1\s+([\d.]+)\s+([\d.]+)\s+cm\s+BT\b/g)];
        assert.ok(starts.length && starts.every(([, x, y]) => +x >= cell.x && +x < cell.x + cell.width
          && +y >= cell.y && +y < cell.y + cell.height), `${label}: text outside the cell at x=${column.x}`);
        return cell.text;
      });
    };
    const [mealPlans, ...rest] = feeRows.map(rowCells);
    const halves = rowCells('Full Meal Plan Partial Payment Option');
    const registration = rowCells('One Time Registration Fee');
    return [mealPlans.map((text, i) => {
      const [low, high] = programs[i].mealPlanOptions.map((option) => option.amountPerYear).sort((a, b) => a - b);
      assert.equal(text, `${dollars(high)}/year ${dollars(low)}/year due July 15th 2026`);
      assert.match(halves[i], new RegExp(`^\\${dollars(high / 2)} due 7-1-26,? & \\${dollars(high / 2)} due 1-1-27$`));
      assert.equal(registration[i], '$50');
      return `${dollars(high)}/year`;
    }), ...rest];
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

test('meal plan half payments are due on the 1st in every school PDF', async () => {
  const { pdfPath } = JSON.parse(await read('../src/data/fees-hours.json'));
  for (const name of ['parent-handbook', pdfPath.match(/([^/]+)\.pdf$/)[1]]) {
    const text = await pdfText(name);
    has(text, /\$450 due 7-1-26 & \$450 due 1-1-27/);
    has(text, /\$800 due 7-1-26 & \$800 due 1-1-27/);
    lacks(text, /\$\d+ due 7-15-26|1-15-27/);
  }
});

test('the school PDFs no longer carry the COVID and mask rules', async () => {
  const handbook = await pdfText('parent-handbook');
  const readiness = await pdfText('school-readiness-guidelines');
  lacks(handbook, /\bmasks?\b|MASK/);
  // Page 6 uses a font with its own letter codes, so check the wording that replaced the COVID paragraph.
  has(handbook, /Sick children are required to stay home and notify us at school\. Visitors are by appointment\./);
  has(readiness, /Sick children are required to stay home/);
  lacks(readiness, /COVID|\bmasks?\b|distancing|Touch-less/i);
});

test('the handbook page matches the Fees page and the PDF', async () => {
  const page = String(await read('../src/data/parent-handbook.md'));
  const { programs, registrationFee } = JSON.parse(await read('../src/data/fees-hours.json'));
  const row = (label) => page.match(new RegExp(`^\\| ${label}.*`, 'm'))[0].split('|').slice(2, -1).map((cell) => cell.trim());
  assert.deepEqual(row('Monthly tuition'), programs.map((p) => `$${p.monthlyTuition}/mth`));
  assert.deepEqual(row('Annual Enrollment Fee'), programs.map((p) => `$${p.annualEnrollmentFee}/year`));
  assert.deepEqual(row('One Time Registration Fee'), programs.map(() => `$${registrationFee.amount}`));
  for (const [i, cell] of row('Full Meal Plan, paid in full').entries()) {
    const [low, high] = programs[i].mealPlanOptions.map((option) => option.amountPerYear).sort((a, b) => a - b);
    assert.equal(cell, `${dollars(low)}/year (regular price ${dollars(high)}), due July 15th 2026`);
    assert.equal(row('Full Meal Plan, Partial')[i], `${dollars(high / 2)} due 7-1-26, & ${dollars(high / 2)} due 1-1-27`);
  }
  for (const fact of [/Mon\/Tue 2:00pm/, /334-740-6192/, /Sick children are required to stay home/, /2026-2027 school year/]) has(page, fact);
  lacks(page, /COVID|\bmasks?\b|1-15-27/i);
});

test('the website gives the tour times and enrollment order in the handbook', async () => {
  const handbook = await pdfText('parent-handbook');
  has(handbook, /Mon\/Tue 2:00pm/);
  const { checklist, interviewSteps } = JSON.parse(await read('../src/data/admissions.json'));
  assert.deepEqual(checklist.map(({ step }) => step), [1, 2, 3, 4, 5]);
  assert.equal(interviewSteps.length, checklist.length);
  assert.match(interviewSteps[2].title, /Registration/);
  assert.match(interviewSteps[3].title, /Child interview/);
  for (const path of ['src/data/admissions.json', 'src/pages/contact.astro', 'public/llms.txt']) {
    const text = String(await read(`../${path}`));
    has(text, /Mondays and Tuesdays between 2:00pm and 3:00pm/);
    lacks(text, /weekdays|1:30pm|2:30pm/i);
  }
});

test('the checklist and interview steps follow the enrollment order', async () => {
  // Published parent handbook, pages 28–30.
  const { checklist, interviewSteps } = JSON.parse(await read('../src/data/admissions.json'));
  const expected = [/tour/i, /questionnaire/i, /regist.*(?:fee)|register.*(?:fee)/i, /child interview/i, /welcome/i];
  assert.deepEqual(checklist.map(({ step }) => step), [1, 2, 3, 4, 5]);
  assert.equal(interviewSteps.length, expected.length);
  for (const [index, pattern] of expected.entries()) {
    assert.match(checklist[index].label, pattern);
    assert.match(interviewSteps[index].title, new RegExp(`^Step ${index + 1}\\s*-`));
    assert.match(interviewSteps[index].title, pattern);
  }
});
