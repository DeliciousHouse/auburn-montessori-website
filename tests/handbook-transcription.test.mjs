import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const text = readFileSync('src/data/parent-handbook.md', 'utf8').toLowerCase();
for (const phrase of ['depart from school at', 'return to school at', 'thank you for the opportunity to serve you', 'school information and parent resources are found']) {
  test(phrase, () => assert.ok(text.includes(phrase), 'missing from online handbook'));
}
