import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { listAndRemove } from './fake-storage.mjs';
import { createStore, classifySyncError } from '../src/storage.js';
import { createRoutine, validateSchedule } from '../src/model.js';

globalThis.BroadcastChannel = undefined;
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });

const owner = '00000000-0000-4000-8000-000000000001';
const clone = value => structuredClone(value);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const PRIVATE = 'Private family title';

// Same contract as the other storage tests, plus per-call overrides that mimic
// supabase-js result shapes ({data, error, status}).
function backend() {
  const db = { rows: new Map(), photos: new Map(), rpcCalls: 0, rpcOverride: null, selectOverride: null };
  db.client = () => {
    const session = { user: { id: owner, email: 'synthetic@example.invalid' } };
    return {
      auth: {
        getSession: async () => ({ data: { session }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        signOut: async () => ({ error: null }),
      },
      from: () => ({ select: () => ({ eq: async () => db.selectOverride?.()
        ?? { data: [...db.rows.values()].map(clone), error: null, status: 200 } }) }),
      storage: { from: () => ({
        upload: async (path, blob) => { db.photos.set(path, blob); return { error: null }; },
        download: async path => db.photos.has(path) ? { data: db.photos.get(path), error: null }
          : { data: null, error: { status: 400, statusCode: '404', message: 'Object not found' } },
        ...listAndRemove(db.photos),
      }) },
      rpc: async (_name, args) => {
        db.rpcCalls++;
        const override = db.rpcOverride?.(args);
        if (override) return override;
        const previous = db.rows.get(args.p_id);
        if (previous && previous.version !== args.p_base_version) {
          return { data: { status: 'conflict', row: clone(previous) }, error: null, status: 200 };
        }
        const row = { id: args.p_id, document: clone(args.p_document), owner_id: owner,
          version: (previous?.version || 0) + 1, deleted: args.p_deleted, updated_at: new Date().toISOString() };
        db.rows.set(row.id, row);
        return { data: { status: 'saved', row: clone(row) }, error: null, status: 200 };
      },
    };
  };
  return db;
}

async function device(t, cloud, diagnostics = []) {
  globalThis.indexedDB = new IDBFactory();
  const store = createStore({ client: cloud.client(), onDiagnostic: (code, detail) => diagnostics.push({ code, detail }) });
  await store.init();
  t.after(() => store.destroy());
  return store;
}

const refused = { data: null, error: { message: 'Invalid schedule', code: '22023', details: null, hint: null }, status: 400 };

function assertContentFree(diagnostics) {
  for (const { code, detail } of diagnostics) {
    assert.match(code, /^[a-z]+\.[a-z_]+$/);
    for (const [name, value] of Object.entries(detail)) {
      assert.ok(['status', 'count'].includes(name), `unexpected diagnostic field ${name}`);
      assert.equal(typeof value, 'number');
    }
  }
  assert.ok(!JSON.stringify(diagnostics).includes(PRIVATE));
}

test('a routine the server refuses is set aside while the others sync', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, diagnostics);
  const bad = createRoutine('bedtime'); bad.title = PRIVATE;
  const good = createRoutine('home');
  await store.save(bad); await store.save(good);
  cloud.rpcOverride = args => args.p_id === bad.id ? refused : null;
  await store.sync();
  assert.ok(cloud.rows.has(good.id), 'the other routine reached the account');
  assert.ok(!cloud.rows.has(bad.id));
  assert.deepEqual(store.get(bad.id), validateSchedule(bad), 'the refused routine is intact on the device');
  assert.equal(store.getStatus().state, 'error');
  assert.match(store.getStatus().message, /one schedule could not sync/);
  assert.deepEqual(diagnostics, [{ code: 'sync.rejected', detail: { status: 400 } }]);
  assertContentFree(diagnostics);
});

test('a refused routine is not retried in a tight loop, but a new edit retries it', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('morning');
  await store.save(plan);
  cloud.rpcOverride = () => refused;
  await store.sync();
  const calls = cloud.rpcCalls;
  await wait(1000);
  assert.equal(cloud.rpcCalls, calls, 'no automatic retry storm');
  cloud.rpcOverride = null;
  const edited = store.get(plan.id); edited.title = 'Our school morning, fixed';
  await store.save(edited);
  await wait(900);
  await store.flush();
  assert.equal(cloud.rows.get(plan.id).document.title, 'Our school morning, fixed');
  assert.equal(store.getStatus().message, 'Saved');
});

test('a routine whose picture exists nowhere does not block the others', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, diagnostics);
  const orphan = createRoutine('home');
  orphan.steps[0].picture = { kind: 'photo', assetId: crypto.randomUUID(), crop: { x: .5, y: .5, zoom: 1 } };
  const good = createRoutine('bedtime');
  await store.save(orphan); await store.save(good);
  await store.sync();
  assert.ok(cloud.rows.has(good.id));
  assert.ok(store.get(orphan.id));
  assert.match(store.getStatus().message, /one schedule could not sync/);
  assert.equal(diagnostics[0].code, 'sync.missing');
});

test('a routine saved by a newer version does not stop the others arriving', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, diagnostics);
  const future = createRoutine('bedtime'), current = createRoutine('home');
  const futureDocument = clone(validateSchedule(future));
  futureDocument.steps[0].picture = { kind: 'illustration', id: 'rocket-from-the-future' };
  const stamp = new Date().toISOString();
  cloud.rows.set(future.id, { id: future.id, document: futureDocument, owner_id: owner, version: 1, deleted: false, updated_at: stamp });
  cloud.rows.set(current.id, { id: current.id, document: validateSchedule(current), owner_id: owner, version: 1, deleted: false, updated_at: stamp });
  await store.sync();
  assert.deepEqual(store.get(current.id), validateSchedule(current));
  assert.equal(store.get(future.id), null);
  assert.match(store.getStatus().message, /Reload My Plan/);
  assert.deepEqual(diagnostics.map(entry => entry.code), ['sync.newer_document']);
});

test('a conflict with an unreadable newer version keeps the local routine and syncs the rest', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const shared = createRoutine('bedtime'), other = createRoutine('home');
  await store.save(shared); await store.sync();
  const futureDocument = clone(cloud.rows.get(shared.id).document);
  futureDocument.steps[0].picture = { kind: 'illustration', id: 'rocket-from-the-future' };
  cloud.rows.set(shared.id, { ...cloud.rows.get(shared.id), document: futureDocument, version: 2 });
  const edited = store.get(shared.id); edited.title = 'Edited on this device';
  await store.save(edited); await store.save(other);
  await store.sync();
  assert.ok(cloud.rows.has(other.id));
  assert.equal(store.get(shared.id).title, 'Edited on this device');
  assert.match(store.getStatus().message, /could not sync/);
});

test('an expired sign-in stops the run, keeps every edit and asks to sign in', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, diagnostics);
  const plan = createRoutine('home');
  await store.save(plan);
  cloud.rpcOverride = () => ({ data: null, error: { message: 'JWT expired', code: 'PGRST303' }, status: 401 });
  await store.sync();
  assert.equal(cloud.rows.size, 0);
  assert.deepEqual(store.get(plan.id), validateSchedule(plan));
  assert.match(store.getStatus().message, /waiting to sync\. Sign in again/);
  assert.deepEqual(diagnostics, [{ code: 'sync.auth', detail: { status: 401 } }]);
});

test('a connection failure keeps edits, says so, and is not reported as a problem', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, diagnostics);
  await store.save(createRoutine('bedtime'));
  cloud.rpcOverride = () => ({ data: null, error: { message: 'TypeError: Failed to fetch', code: '' }, status: 0 });
  await store.sync();
  assert.match(store.getStatus().message, /waiting to sync\. Check your connection\./);
  assert.deepEqual(diagnostics, []);
  cloud.rpcOverride = null;
  await store.sync();
  assert.equal(store.getStatus().message, 'Saved');
});

test('failure kinds follow supabase-js result shapes', () => {
  assert.equal(classifySyncError({ status: 400, statusCode: '403', message: 'new row violates row-level security policy' }), 'auth');
  assert.equal(classifySyncError({ code: '42501' }, 401), 'auth');
  assert.equal(classifySyncError({ code: '22023' }, 400), 'rejected');
  assert.equal(classifySyncError({ code: 'PGRST202' }, 404), 'rejected');
  assert.equal(classifySyncError({ status: 503 }), 'network');
  assert.equal(classifySyncError({ status: 429 }), 'network');
  assert.equal(classifySyncError({ message: 'AbortError: signal is aborted', code: '' }, 0), 'network');
  assert.equal(classifySyncError({ name: 'StorageUnknownError', message: 'Failed to fetch' }), 'network');
  assert.equal(classifySyncError(Object.assign(new Error('x'), { syncKind: 'account' })), 'account');
  assert.equal(classifySyncError(new Error('Device storage is unavailable.')), 'unknown');
});
