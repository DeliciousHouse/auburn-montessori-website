import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../chat/server.mjs', import.meta.url));
const data = fileURLToPath(new URL('../src/data/', import.meta.url));

async function getReady(config) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-config-fixture-'));
  const file = join(dir, 'config.json');
  let child;
  try {
    await writeFile(file, JSON.stringify(config));
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const { port } = reservation.address();
    await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
    child = spawn(process.execPath, [entry], {
      env: { ...process.env, CHAT_CONFIG: file, CHAT_DATA: data, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 7000,
    });
    const timeout = AbortSignal.timeout(5000);
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      if (chunk.toString().includes('chat ready')) {
        const response = await fetch(`http://127.0.0.1:${port}/api/chat`, { signal: timeout });
        assert.equal(response.status, 200);
        return (await response.json()).ready;
      }
    }
    assert.fail('chat exited before listening');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test('the real chat entrypoint reports not ready with a key but no model URL', async () => {
  assert.equal(await getReady({}), false, 'empty config remains disabled');
  assert.equal(await getReady({ hermesKey: 'synthetic-no-provider' }), false, 'key alone must not enable chat');
});

const modelUrl = 'http://127.0.0.1:1';

test('the real chat entrypoint rejects an unusable model URL or key', async () => {
  for (const hermesUrl of ['', '/relative', 'ftp://127.0.0.1', `${modelUrl}?query=1`, `${modelUrl}#`]) {
    assert.equal(await getReady({ hermesUrl, hermesKey: 'synthetic-no-provider' }), false, hermesUrl);
  }
  assert.equal(await getReady({ hermesUrl: modelUrl }), false, 'URL alone must not enable chat');
  assert.equal(await getReady({ hermesUrl: modelUrl, hermesKey: ' ' }), false, 'blank key must not enable chat');
});

test('the real chat entrypoint reports ready for complete config without contacting the model', async () => {
  assert.equal(await getReady({ hermesUrl: modelUrl, hermesKey: 'synthetic-no-provider' }), true);
});
