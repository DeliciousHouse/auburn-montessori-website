import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const fixture = { email: 'tours@example.org', phone: '+12025550123' };

test('validates the runtime contact and refuses malformed or unsafe values', async () => {
  const { validateContact } = await import('../src/lib/inquiry-contact.mjs');
  assert.deepEqual(validateContact(fixture), fixture);
  for (const value of [null, {}, { ...fixture, email: 'a@example.org?cc=x' }, { ...fixture, email: 'a@example.org\nBcc:x' }, { ...fixture, phone: '2025550123' }, { ...fixture, phone: '+442025550123' }, { ...fixture, phone: 12025550123 }]) {
    assert.equal(validateContact(value), null);
  }
});

test('fetch failures and invalid responses never return a destination', async () => {
  const { loadContact } = await import('../src/lib/inquiry-contact.mjs');
  assert.deepEqual(await loadContact(async (url, options) => {
    assert.equal(url, '/inquiry-contact.json');
    assert.equal(options.cache, 'no-store');
    return { ok: true, json: async () => fixture };
  }), fixture);
  assert.equal(await loadContact(async () => ({ ok: false })), null);
  assert.equal(await loadContact(async () => ({ ok: true, json: async () => ({}) })), null);
  assert.equal(await loadContact(async () => { throw Error('offline'); }), null);
});

test('tour mailto uses the validated recipient and encodes the full subject and body', async () => {
  const { tourMailto } = await import('../src/lib/inquiry-contact.mjs');
  const url = tourMailto(fixture, { parentName: 'Alex & Sam', childName: 'A=B', email: 'family@example.org', phone: '555', childDob: '01/02/2020', message: 'a & b\nhello' });
  const [recipient, query] = url.split('?');
  assert.equal(recipient, 'mailto:tours@example.org');
  const params = new URLSearchParams(query);
  assert.equal(params.get('subject'), 'Tour request – Alex & Sam');
  assert.equal(params.get('body'), "I would like to schedule a tour of Auburn Montessori School - The Children's House.\nAvailable tour times: Mondays and Tuesdays between 2:00pm and 3:00pm\nIf these times do not work for us, we will include an alternate time in the message.\nParent/Guardian Name: Alex & Sam\nChild's Name: A=B\nEmail: family@example.org\nPhone: 555\nChild's Date of Birth: 01/02/2020\n\nMessage:\na & b\nhello");
  assert.throws(() => tourMailto(null, {}));
});

test('runtime mount is one read-only file and cannot create a missing host path', async () => {
  const compose = await readFile(new URL('../docker-compose.yml', import.meta.url), 'utf8');
  assert.match(compose, /source: \/var\/lib\/auburn-montessori-website\/contact\/inquiry-contact\.json/);
  assert.match(compose, /target: \/usr\/share\/nginx\/html\/inquiry-contact\.json/);
  assert.match(compose, /read_only: true/);
  assert.match(compose, /create_host_path: false/);
});
