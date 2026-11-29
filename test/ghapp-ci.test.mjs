import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mintCiToken, revokeCiToken } from '../lib/ghapp.mjs';

test('CI requests a read-only installation token for the exact repository names', async (t) => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const app = { id: 17, pem: privateKey };
  const token = 'ghs_' + 'fixture'.repeat(6);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/app/installations?per_page=100')) {
      return Response.json([{ id: 2, account: { login: 'other' } }, { id: 3, account: { login: 'ACME' } }]);
    }
    if (url.endsWith('/app/installations/3/access_tokens')) return Response.json({ token });
    if (url.endsWith('/installation/token')) return new Response(null, { status: 204 });
    assert.fail('unexpected request: ' + url);
  });
  assert.equal(await mintCiToken('acme', [], app), null);
  assert.equal(calls.length, 0);
  assert.equal(await mintCiToken('acme', ['dependency-a', 'dependency-b'], app), token);
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    repositories: ['dependency-a', 'dependency-b'],
    permissions: { contents: 'read' },
  });
  await revokeCiToken(token);
  assert.equal(calls[2].options.method, 'DELETE');
  assert.equal(calls[2].options.headers.Authorization, 'Bearer ' + token);
});
