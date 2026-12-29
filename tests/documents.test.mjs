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
const nextYear = async () => JSON.parse(await read('../src/data/fees-hours-2027-2028.json'));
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

test('the 2026-2027 parent handbook quotes the same fees as the Fees page', async () => {
  const { programs } = JSON.parse(await read('../src/data/fees-hours.json'));
  const rows = handbookFeeTable(await pdfStreams('parent-handbook-2026-2027'), programs);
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

test('the 2027-2028 handbook and fee sheet quote the same fees as the Fees page', async () => {
  const { programs, pdfPath } = await nextYear();
  const fullDay = dollars(programs[1].mealPlanPerYear / 2);
  const partDay = dollars(programs[0].mealPlanPerYear / 2);
  assert.equal(programs[1].mealPlanPerYear, programs[2].mealPlanPerYear); // the two programs share one meal plan cell
  for (const name of ['parent-handbook', pdfPath.match(/([^/]+)\.pdf$/)[1]]) {
    const text = await pdfText(name);
    assert.deepEqual(text.match(/\$[\d,]+\/mth/g), programs.map((p) => `${dollars(p.monthlyTuition)}/mth`), `${name}: tuition`);
    for (const { annualEnrollmentFee, mealPlanPerYear } of programs) {
      assert.ok(text.includes(`${dollars(annualEnrollmentFee)}/year`), `${name}: enrollment fee`);
      assert.ok(text.includes(`${dollars(mealPlanPerYear)}/year`), `${name}: meal plan`);
    }
    for (const half of [partDay, fullDay]) assert.ok(text.includes(`${half} due 7-1-27 & ${half} due 1-1-28`), `${name}: ${half} halves`);
    lacks(text, /7-1-26|1-1-27|7-15|1-15-27/);
  }
});

test('the school PDFs send parents to the current website, address and phone', async () => {
  const handbook = await pdfText('parent-handbook');
  const readiness = await pdfText('school-readiness-guidelines');
  has(handbook, /https:\/\/auburnmontessori\.org/);
  has(handbook, /334-740-6192/);
  has(handbook, /2027-2028/);
  has(readiness, /2027-2028/);
  lacks(handbook, /321 East|2022-2023/);
  lacks(readiness, /2026-2027/);

  // Closed sites and last year's forms.
  lacks(handbook, /auburnmontessorischool|hubbli|209-2513/);
  // The form's template placeholders, and dates that went stale every fall.
  lacks(readiness, /1234 Main|Anytown|example\.com|Aug 31|Oct 30/);
});

test('2026-2027 meal plan half payments are due on the 1st in every school PDF', async () => {
  const { pdfPath } = JSON.parse(await read('../src/data/fees-hours.json'));
  for (const name of ['parent-handbook-2026-2027', pdfPath.match(/([^/]+)\.pdf$/)[1]]) {
    const text = await pdfText(name);
    has(text, /\$450 due 7-1-26 & \$450 due 1-1-27/);
    has(text, /\$800 due 7-1-26 & \$800 due 1-1-27/);
    lacks(text, /\$\d+ due 7-15-26|1-15-27/);
  }
});

test('the school PDFs no longer carry the COVID and mask rules', async () => {
  for (const name of ['parent-handbook', 'parent-handbook-2026-2027']) {
    const handbook = await pdfText(name);
    lacks(handbook, /\bmasks?\b|MASK/);
    // Page 6 uses a font with its own letter codes, so check the wording that replaced the COVID paragraph.
    has(handbook, /Sick children are required to stay home and notify us at school\. Visitors/);
  }
  lacks(await pdfText('school-readiness-guidelines'), /COVID|\bmasks?\b|distancing|Touch-less/i);
});

test('the handbook page matches the 2027-2028 fees and the PDF', async () => {
  const page = String(await read('../src/data/parent-handbook.md'));
  const { programs, registrationFee } = await nextYear();
  const row = (label) => page.match(new RegExp(`^\\| ${label}.*`, 'm'))[0].split('|').slice(2, -1).map((cell) => cell.trim());
  assert.deepEqual(row('Monthly tuition'), programs.map((p) => `${dollars(p.monthlyTuition)}/mth`));
  assert.deepEqual(row('Annual Enrollment Fee'), programs.map((p) => `${dollars(p.annualEnrollmentFee)}/year, due 2-5-27`));
  assert.deepEqual(row('One Time Registration Fee'), programs.map(() => dollars(registrationFee)));
  assert.deepEqual(row('Annual Meal Plan'), programs.map((p) => `${dollars(p.mealPlanPerYear)}/year, due July 1st 2027`));
  assert.deepEqual(row('Semi-Annual Meal Plan'), programs.map((p) => `${dollars(p.mealPlanPerYear / 2)} due 7-1-27 & ${dollars(p.mealPlanPerYear / 2)} due 1-1-28`));
  for (const fact of [/Mon\/Tue 2:00pm/, /334-740-6192/, /Sick children are required to stay home/, /2027-2028 school year/]) has(page, fact);
  lacks(page, /COVID|\bmasks?\b|1-15-27|7-1-26/i);
});

test('every PDF the site offers exists', async () => {
  const { keyDocuments } = JSON.parse(await read('../src/data/resources.json'));
  for (const { href } of keyDocuments) await read(`../public${href}`);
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
  // Published parent handbook, pages 29–31.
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
