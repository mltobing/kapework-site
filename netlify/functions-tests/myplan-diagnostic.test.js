'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installFakeSupabase, setFixture } = require('./_fake-supabase');
installFakeSupabase();

process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-service-key';

const { handler, _test } = require('../functions/myplan-diagnostic');

let ipCounter = 0;
const valid = { code: 'sync.rejected', version: '2026-12-10', status: 400, count: 1, online: true, signedIn: true };
function request(overrides = {}) {
  const { body = JSON.stringify(valid), headers = {}, ...rest } = overrides;
  return {
    httpMethod: 'POST',
    // A fresh IP per request keeps rate limiting out of unrelated tests.
    headers: { origin: 'https://create.kapework.com', 'x-nf-client-connection-ip': `198.51.100.${++ipCounter % 250}`,
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', ...headers },
    body,
    ...rest,
  };
}
function recordInserts() {
  const inserts = [];
  setFixture({ tables: { app_errors: state => { inserts.push(state.payload); return { data: null, error: null }; } } });
  return inserts;
}

test('a valid report stores only the code, small numbers, booleans and a coarse platform', async () => {
  const inserts = recordInserts();
  const response = await handler(request());
  assert.equal(response.statusCode, 204);
  assert.deepEqual(inserts, [{ source: 'myplan', message: 'sync.rejected',
    detail: { version: '2026-12-10', status: 400, count: 1, online: true, signedIn: true, platform: 'ios' } }]);
});

test('extra fields, free text and unknown codes are refused without storing anything', async () => {
  const inserts = recordInserts();
  const cases = [
    { ...valid, title: 'Our bedtime' },
    { ...valid, code: 'Our bedtime' },
    { ...valid, status: 'Invalid schedule' },
    { ...valid, count: -1 },
    { ...valid, version: 'https://create.kapework.com/myplan/' },
    { code: 'sync.rejected' },
    [valid],
  ];
  for (const body of cases) {
    const response = await handler(request({ body: JSON.stringify(body) }));
    assert.equal(response.statusCode, 400, JSON.stringify(body));
  }
  assert.equal((await handler(request({ body: 'not json' }))).statusCode, 400);
  assert.equal((await handler(request({ body: JSON.stringify({ ...valid, pad: 'x'.repeat(2000) }) }))).statusCode, 413);
  assert.deepEqual(inserts, []);
});

test('only Kapework origins, or a same-origin beacon without Origin, are accepted', async () => {
  const inserts = recordInserts();
  assert.equal((await handler(request({ headers: { origin: 'https://evil.example' } }))).statusCode, 403);
  assert.equal((await handler(request({ headers: { origin: 'https://kapework.com.evil.example' } }))).statusCode, 403);
  assert.equal((await handler(request({ headers: { origin: '' } }))).statusCode, 403);
  assert.equal((await handler(request({ headers: { origin: '', 'sec-fetch-site': 'cross-site' } }))).statusCode, 403);
  assert.equal((await handler(request({ headers: { origin: '', 'sec-fetch-site': 'same-origin' } }))).statusCode, 204);
  assert.equal(inserts.length, 1);
});

test('non-POST requests are refused and preflight is answered', async () => {
  recordInserts();
  assert.equal((await handler(request({ httpMethod: 'GET' }))).statusCode, 405);
  assert.equal((await handler(request({ httpMethod: 'OPTIONS' }))).statusCode, 204);
});

test('reports are rate limited per client address', async () => {
  const inserts = recordInserts();
  const headers = { 'x-nf-client-connection-ip': '203.0.113.77' };
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await handler(request({ headers }))).statusCode);
  assert.deepEqual(codes.slice(0, 30), Array(30).fill(204));
  assert.equal(codes[30], 429);
  assert.equal(inserts.length, 30);
});

test('a database failure returns 503 without echoing anything', async () => {
  setFixture({ tables: { app_errors: () => ({ data: null, error: { code: '42P01', message: 'relation "app_errors" does not exist' } }) } });
  const originalError = console.error; const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const response = await handler(request());
    assert.equal(response.statusCode, 503);
    assert.equal(response.body, '');
    assert.deepEqual(logged, ['[myplan-diagnostic] insert failed 42P01']);
  } finally { console.error = originalError; }
});

test('base64-encoded beacon bodies are accepted', async () => {
  const inserts = recordInserts();
  const response = await handler(request({ body: Buffer.from(JSON.stringify(valid)).toString('base64'), isBase64Encoded: true }));
  assert.equal(response.statusCode, 204);
  assert.equal(inserts.length, 1);
});

test('platform families are coarse', () => {
  assert.equal(_test.platformOf('Mozilla/5.0 (Linux; Android 15; Pixel 9)'), 'android');
  assert.equal(_test.platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), 'mac');
  assert.equal(_test.platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'windows');
  assert.equal(_test.platformOf(''), 'other');
});

test('server and browser code lists match exactly', async () => {
  const client = await import('../../apps/create/myplan/src/diagnostics.js');
  assert.deepEqual([..._test.CODES].sort(), [...client.DIAGNOSTIC_CODES].sort());
  // Every payload the browser can build is accepted by the server.
  for (const code of client.DIAGNOSTIC_CODES) {
    assert.ok(_test.validPayload(client.diagnosticPayload(code, { status: 503, count: 2 }, { signedIn: false })), code);
  }
});
