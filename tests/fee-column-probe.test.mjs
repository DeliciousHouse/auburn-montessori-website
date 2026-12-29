import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

function pdf(rows) {
  const stream = `BT /F1 12 Tf 50 700 Td 20 TL ${rows.map((row) => `(${row}) Tj T*`).join('\n')} ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((value, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${value}\nendobj\n`;
    return offset;
  });
  return `${out}xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`;
}

test('the handbook fee test rejects one wrong program meal price even when that price also occurs in another column', () => {
  const root = mkdtempSync(resolve('.fee-probe-'));
  try {
    for (const dir of ['tests', 'src/data', 'public/documents']) mkdirSync(join(root, dir), { recursive: true });
    copyFileSync('tests/documents.test.mjs', join(root, 'tests/documents.test.mjs'));
    const programs = [710, 820, 830].map((amountPerYear, i) => ({
      name: `Program ${i + 1}`, monthlyTuition: 100 + i, annualEnrollmentFee: 200 + i, mealPlanOptions: [{ amountPerYear }],
    }));
    writeFileSync(join(root, 'src/data/fees-hours.json'), JSON.stringify({ programs }));
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const run = (amount) => {
      writeFileSync(join(root, 'public/documents/parent-handbook-2026-2027.pdf'), pdf([
        'Program 1             Program 2             Program 3',
        `$710/year             $${amount}/year             $830/year`,
        '$100/mth              $101/mth              $102/mth',
        '$200/year              $201/year              $202/year',
        'Program 2 meal details: $820/year',
      ]));
      const result = spawnSync(process.execPath, ['--test', '--test-name-pattern=2026-2027 parent handbook quotes the same fees', 'tests/documents.test.mjs'], { cwd: root, encoding: 'utf8', env });
      assert.ifError(result.error);
      return result;
    };
    const control = run(820);
    assert.equal(control.status, 0, control.stdout + control.stderr);
    const mutant = run(830);
    assert.equal(mutant.status, 1, `Wrong Program 2 rate was accepted:\n${mutant.stdout}${mutant.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
