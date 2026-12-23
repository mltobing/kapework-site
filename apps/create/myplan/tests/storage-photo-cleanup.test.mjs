import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { listAndRemove } from './fake-storage.mjs';
import { createStore } from '../src/storage.js';
import { createRoutine, duplicateSchedule } from '../src/model.js';

globalThis.BroadcastChannel = undefined;
const navigatorValue = { onLine: true };
Object.defineProperty(globalThis, 'navigator', { value: navigatorValue, configurable: true });

const owner = '00000000-0000-4000-8000-000000000001';
const clone = value => structuredClone(value);
const DAY = 24 * 60 * 60 * 1000;
const path = id => `${owner}/assets/${id}.jpg`;

function backend() {
  const db = { rows: new Map(), photos: new Map(), calls: { list: 0, remove: [] }, rpcNames: [],
    removeOverride: null, eraseOverride: null, rpcOverride: null };
  db.client = () => {
    const session = { user: { id: owner, email: 'synthetic@example.invalid' } };
    const storage = listAndRemove(db.photos, db.calls);
    return {
      auth: {
        getSession: async () => ({ data: { session }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        signOut: async () => ({ error: null }),
      },
      from: () => ({ select: () => ({ eq: async () => ({ data: [...db.rows.values()].map(clone), error: null, status: 200 }) }) }),
      storage: { from: () => ({
        upload: async (objectPath, blob) => {
          if (db.photos.has(objectPath)) return { error: { statusCode: '409' } };
          db.photos.set(objectPath, blob); return { error: null };
        },
        download: async objectPath => db.photos.has(objectPath) ? { data: db.photos.get(objectPath), error: null }
          : { data: null, error: { status: 400, statusCode: '404', message: 'Object not found' } },
        list: storage.list,
        remove: async paths => db.removeOverride?.(paths) ?? storage.remove(paths),
      }) },
      rpc: async (name, args) => {
        db.rpcNames.push(name);
        if (name === 'myplan_erase_all') {
          const override = db.eraseOverride?.();
          if (override) return override;
          let erased = 0;
          for (const row of db.rows.values()) {
            if (row.deleted) continue;
            row.document = { id: row.id, title: '', steps: [], reward: null, print: row.document.print };
            row.deleted = true; row.version++; erased++;
          }
          return { data: erased, error: null, status: 200 };
        }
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

// Each device has its own IndexedDB. Pass the same factory to reopen a page.
async function device(t, cloud, { factory = new IDBFactory(), diagnostics = [] } = {}) {
  globalThis.indexedDB = factory;
  const store = createStore({ client: cloud?.client(), onDiagnostic: (code, detail) => diagnostics.push({ code, detail }) });
  await store.init();
  t.after(() => store.destroy());
  return Object.assign(store, { factory });
}

async function picture() {
  return { id: crypto.randomUUID(), blob: new Blob([await readFile(new URL('./photo-fixture.jpg', import.meta.url))], { type: 'image/jpeg' }), width: 4, height: 3 };
}

async function routineWithPhoto(store, photo) {
  photo ??= await picture();
  await store.putPhoto(photo);
  const plan = createRoutine('bedtime');
  plan.steps[0].picture = { kind: 'photo', assetId: photo.id, crop: { x: .5, y: .5, zoom: 1 } };
  await store.save(plan);
  return { plan, photo };
}

// Device copy of a photo, read straight from IndexedDB (getPhoto would download it).
function localPhoto(store, scope, id) {
  return new Promise((resolve, reject) => {
    const request = store.factory.open('kapework-myplan-v1', 1);
    request.onsuccess = () => {
      const db = request.result;
      const get = db.transaction('photos').objectStore('photos').get(`${scope}:${id}`);
      get.onsuccess = () => { db.close(); resolve(get.result || null); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
    request.onerror = () => reject(request.error);
  });
}

function withOtherTab(t) {
  navigatorValue.locks = { query: async () => ({ held: [{ name: 'kapework-myplan-v1:tab:someone-else' }] }) };
  t.after(() => { delete navigatorValue.locks; });
}

test('deleting a routine removes its photo from the cloud and this device after sync', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  assert.ok(cloud.photos.has(path(photo.id)));

  await store.remove(plan.id);
  await store.sync();
  assert.equal(cloud.photos.has(path(photo.id)), false);
  assert.equal(await localPhoto(store, owner, photo.id), null);
  assert.equal(cloud.rows.get(plan.id).deleted, true);
  assert.equal(store.getStatus().message, 'Saved');
});

test('a photo shared with a duplicate stays when one of them is deleted', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(store);
  const copy = await store.duplicate(plan.id);
  await store.sync();
  await store.remove(plan.id);
  await store.sync();
  assert.ok(cloud.photos.has(path(photo.id)));
  assert.ok(await localPhoto(store, owner, photo.id));
  assert.equal((await store.getPhoto(photo.id)).id, photo.id);
  assert.ok(store.get(copy.id));
});

test('a routine deleted on another device also clears that photo from this device', async t => {
  const cloud = backend(), phone = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(phone);
  await phone.sync();
  const laptop = await device(t, cloud);
  await laptop.sync();
  await laptop.getPhoto(photo.id); // Cached on the laptop.
  assert.ok(await localPhoto(laptop, owner, photo.id));

  await phone.remove(plan.id);
  await phone.sync();
  await laptop.sync();
  assert.equal(laptop.get(plan.id), null);
  assert.equal(await localPhoto(laptop, owner, photo.id), null);
});

test('photos wait while any routine cannot sync, then go after a clean sync', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  const refused = createRoutine('home');
  await store.save(refused);
  cloud.rpcOverride = args => args.p_id === refused.id
    ? { data: null, error: { message: 'Invalid schedule', code: '22023' }, status: 400 } : null;
  await store.remove(plan.id);
  await store.sync();
  assert.equal(cloud.rows.get(plan.id).deleted, true);
  assert.ok(cloud.photos.has(path(photo.id)), 'kept while a routine is set aside');

  cloud.rpcOverride = null;
  await store.remove(refused.id); // The person deletes the routine that would not sync.
  await store.sync();
  assert.equal(cloud.photos.has(path(photo.id)), false);
});

test('the background sweep removes old leftovers but keeps new and recently used photos', async t => {
  const cloud = backend(), factory = new IDBFactory();
  const first = await device(t, cloud, { factory });
  const { plan, photo } = await routineWithPhoto(first);
  await first.sync();
  const leftover = crypto.randomUUID(), fresh = crypto.randomUUID();
  cloud.photos.set(path(leftover), new Blob(['x'], { type: 'image/jpeg' }));
  cloud.photos.set(path(fresh), new Blob(['x'], { type: 'image/jpeg' }));
  cloud.photos.times.set(path(fresh), Date.now() - 60 * 1000);

  // Replace the photo. Undo could bring the old one back, so this page keeps it.
  const replacement = await picture();
  await first.putPhoto(replacement);
  const edited = first.get(plan.id);
  edited.steps[0].picture = { kind: 'photo', assetId: replacement.id, crop: { x: .5, y: .5, zoom: 1 } };
  await first.save(edited);
  await first.sync();
  assert.ok(cloud.photos.has(path(photo.id)), 'replaced photo kept for Undo on this page');
  first.destroy();

  // The next time My Plan opens, a day later, the leftovers go.
  const realNow = Date.now();
  t.mock.method(Date, 'now', () => realNow + 2 * DAY);
  const reopened = await device(t, cloud, { factory });
  await reopened.sync();
  assert.equal(cloud.photos.has(path(photo.id)), false);
  assert.equal(cloud.photos.has(path(leftover)), false);
  assert.equal(cloud.photos.has(path(replacement.id)), true);
  assert.equal(await localPhoto(reopened, owner, photo.id), null);
  assert.ok(await localPhoto(reopened, owner, replacement.id));
  // Uploaded a minute before the first page; two days old by now.
  assert.equal(cloud.photos.has(path(fresh)), false);
});

test('a photo uploaded less than a day ago is never swept', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const fresh = crypto.randomUUID();
  cloud.photos.set(path(fresh), new Blob(['x'], { type: 'image/jpeg' }));
  cloud.photos.times.set(path(fresh), Date.now() - 60 * 1000);
  await store.save(createRoutine('home'));
  await store.sync();
  assert.ok(cloud.photos.has(path(fresh)));
});

test('a photo referred to anywhere in a document from a newer My Plan is kept', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const kept = crypto.randomUUID(), id = crypto.randomUUID();
  cloud.photos.set(path(kept), new Blob(['x'], { type: 'image/jpeg' }));
  cloud.rows.set(id, { id, owner_id: owner, version: 1, deleted: false, updated_at: new Date().toISOString(),
    document: { id, title: 'Future', format: 9, pages: [{ media: [{ asset: kept }] }] } });
  await store.sync();
  assert.ok(cloud.photos.has(path(kept)));
});

test('another device re-uploads a photo it still has when the cloud copy was removed', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  cloud.photos.delete(path(photo.id)); // For example removed after a deletion elsewhere.
  const edited = store.get(plan.id); edited.title = 'Evening';
  await store.save(edited);
  await store.sync();
  assert.ok(cloud.photos.has(path(photo.id)));
  assert.equal(store.getStatus().message, 'Saved');
});

test('a failed cleanup keeps saving intact, says so, reports a code and retries', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, { diagnostics });
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  cloud.removeOverride = () => ({ data: null, error: { statusCode: '400', status: 400, message: 'refused' } });
  await store.remove(plan.id);
  await store.sync();
  assert.equal(cloud.rows.get(plan.id).deleted, true);
  assert.equal(store.getStatus().state, 'saved');
  assert.match(store.getStatus().message, /deleted photos are still waiting/);
  assert.deepEqual(diagnostics.map(d => d.code), ['cleanup.failed']);
  assert.deepEqual(Object.keys(diagnostics[0].detail), ['status']);

  cloud.removeOverride = null;
  await store.sync();
  assert.equal(cloud.photos.has(path(photo.id)), false);
  assert.equal(store.getStatus().message, 'Saved');
});

test('another open tab stops the background sweep but not the deleted routine’s photos', async t => {
  withOtherTab(t);
  const cloud = backend(), store = await device(t, cloud);
  const leftover = crypto.randomUUID();
  cloud.photos.set(path(leftover), new Blob(['x'], { type: 'image/jpeg' }));
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  await store.remove(plan.id);
  await store.sync();
  assert.ok(cloud.photos.has(path(leftover)));
  assert.equal(cloud.photos.has(path(photo.id)), false);
});

test('deleting a device draft removes its photo from this device at once', async t => {
  const store = await device(t, null);
  const { plan, photo } = await routineWithPhoto(store);
  assert.ok(await localPhoto(store, 'guest', photo.id));
  await store.remove(plan.id);
  await store.flushLocal();
  assert.equal(await localPhoto(store, 'guest', photo.id), null);
});

test('erase all clears the account in the cloud, on this device and on other devices', async t => {
  const cloud = backend(), phone = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(phone);
  const second = createRoutine('home'); second.title = 'Private family title';
  await phone.save(second);
  await phone.sync();
  const laptop = await device(t, cloud);
  await laptop.sync();
  await laptop.getPhoto(photo.id);

  const result = await phone.eraseAll();
  assert.deepEqual(result, { photosPending: false });
  assert.ok(cloud.rpcNames.includes('myplan_erase_all'));
  assert.equal(cloud.photos.size, 0);
  assert.deepEqual(phone.list(), []);
  assert.equal(await localPhoto(phone, owner, photo.id), null);
  for (const row of cloud.rows.values()) {
    assert.equal(row.deleted, true);
    assert.ok(!JSON.stringify(row.document).includes('Private family title'));
    assert.deepEqual(row.document.steps, []);
  }

  await laptop.sync();
  assert.deepEqual(laptop.list(), []);
  assert.equal(await localPhoto(laptop, owner, photo.id), null);
  // Nothing comes back on the next sync from the erased device.
  await phone.sync();
  assert.deepEqual(phone.list(), []);
  assert.equal(phone.get(plan.id), null);
});

test('erase all leaves everything in place when the server refuses or the device is offline', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const { plan, photo } = await routineWithPhoto(store);
  await store.sync();
  cloud.eraseOverride = () => ({ data: null, error: { status: 500, message: 'unavailable' }, status: 500 });
  await assert.rejects(store.eraseAll(), /did not finish/);
  assert.ok(store.get(plan.id));
  assert.ok(cloud.photos.has(path(photo.id)));

  navigatorValue.onLine = false;
  t.after(() => { navigatorValue.onLine = true; });
  await assert.rejects(store.eraseAll(), /connect to the internet/);
  assert.ok(store.get(plan.id));
});

test('erase all reports photos still pending when their removal fails', async t => {
  const cloud = backend(), diagnostics = [], store = await device(t, cloud, { diagnostics });
  await routineWithPhoto(store);
  await store.sync();
  cloud.removeOverride = () => ({ data: null, error: { statusCode: '400', status: 400, message: 'refused' } });
  assert.deepEqual(await store.eraseAll(), { photosPending: true });
  assert.deepEqual(store.list(), []);
  assert.ok(diagnostics.some(d => d.code === 'erase.failed'));
  assert.match(store.getStatus().message, /deleted photos are still waiting/);

  cloud.removeOverride = null;
  await store.sync();
  assert.equal(cloud.photos.size, 0);
});

test('erase all refuses while another My Plan tab is open', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('home'); await store.save(plan);
  withOtherTab(t);
  await assert.rejects(store.eraseAll(), /close other My Plan tabs/);
  assert.ok(store.get(plan.id));
});

test('erase all on a signed-out device clears only that device’s drafts', async t => {
  const store = await device(t, null);
  const { plan, photo } = await routineWithPhoto(store);
  const copy = duplicateSchedule(plan); await store.save(copy);
  assert.deepEqual(await store.eraseAll(), { photosPending: false });
  assert.deepEqual(store.list(), []);
  assert.equal(await localPhoto(store, 'guest', photo.id), null);
});
