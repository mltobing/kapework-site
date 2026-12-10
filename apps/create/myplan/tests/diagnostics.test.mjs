import test from 'node:test';
import assert from 'node:assert/strict';
import { createDiagnostics, diagnosticPayload, DIAGNOSTIC_CODES, APP_VERSION } from '../src/diagnostics.js';

test('a payload holds only the code, version, bounded numbers and booleans', () => {
  assert.deepEqual(diagnosticPayload('sync.rejected', { status: 400, count: 2, message: 'Our bedtime' }, { signedIn: true, online: true }),
    { code: 'sync.rejected', version: APP_VERSION, status: 400, count: 2, online: true, signedIn: true });
  assert.deepEqual(diagnosticPayload('sync.auth', { status: 'Invalid schedule', count: 1e9 }),
    { code: 'sync.auth', version: APP_VERSION, status: 0, count: 0, online: true, signedIn: false });
  assert.equal(diagnosticPayload('Our bedtime'), null);
  assert.ok(DIAGNOSTIC_CODES.every(code => /^[a-z]+\.[a-z_]+$/.test(code)));
});

test('each code is sent once per page load and unknown codes are ignored', () => {
  const sent = [];
  const report = createDiagnostics({ send: body => sent.push(JSON.parse(body)), context: () => ({ signedIn: true }) });
  assert.equal(report('sync.rejected', { status: 400 }), true);
  assert.equal(report('sync.rejected', { status: 400 }), false);
  assert.equal(report('sync.auth'), true);
  assert.equal(report('not.a_code'), false);
  assert.deepEqual(sent.map(entry => entry.code), ['sync.rejected', 'sync.auth']);
});

test('reporting never throws, even when sending fails', () => {
  const report = createDiagnostics({ send: () => { throw new Error('offline'); } });
  assert.doesNotThrow(() => report('local.save_failed'));
  const broken = createDiagnostics({ context: () => { throw new Error('no store yet'); } });
  assert.doesNotThrow(() => broken('local.open_failed'));
});
