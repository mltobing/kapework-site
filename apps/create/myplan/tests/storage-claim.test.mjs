import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { IDBFactory } from 'fake-indexeddb';
import { listAndRemove } from './fake-storage.mjs';
import { createStore } from '../src/storage.js';
import { createRoutine, duplicateSchedule, validateSchedule } from '../src/model.js';

globalThis.BroadcastChannel = undefined;
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });

const owner = '00000000-0000-4000-8000-000000000001';
const otherOwner = '00000000-0000-4000-8000-000000000002';
const clone = value => structuredClone(value);

function backend() {
  const db = { rows: new Map(), photos: new Map(), uploads: 0 };
  db.client = () => {
    let currentOwner = null;
    const session = () => currentOwner ? { user: { id: currentOwner, email: 'synthetic@example.invalid' } } : null;
    return {
      auth: {
        getSession: async () => ({ data: { session: session() }, error: null }),
        onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
        signInWithPassword: async ({ email }) => {
          currentOwner = email === 'other@example.invalid' ? otherOwner : owner;
          return { data: { session: session() }, error: null };
        },
        signOut: async () => { currentOwner = null; return { error: null }; },
      },
      from: () => ({ select: () => ({ eq: async (_key, id) => ({ data: [...db.rows.values()].filter(row => row.owner_id === id).map(clone), error: null }) }) }),
      storage: { from: () => ({
        upload: async (path, blob) => {
          db.uploads++;
          if (db.photos.has(path)) return { error: { statusCode: '409' } };
          db.photos.set(path, blob); return { error: null };
        },
        download: async path => ({ data: db.photos.get(path), error: db.photos.has(path) ? null : { status: 404 } }),
        ...listAndRemove(db.photos),
      }) },
      rpc: async (_name, args) => {
        const previous = db.rows.get(args.p_id);
        if (previous && (previous.owner_id !== currentOwner || previous.version !== args.p_base_version)) {
          return { data: { status: 'conflict', row: previous.owner_id === currentOwner ? clone(previous) : null }, error: null };
        }
        const row = { id: args.p_id, document: clone(args.p_document), owner_id: currentOwner,
          version: (previous?.version || 0) + 1, deleted: args.p_deleted, updated_at: new Date().toISOString() };
        db.rows.set(row.id, row);
        return { data: { status: 'saved', row: clone(row) }, error: null };
      },
    };
  };
  return db;
}

async function device(t, cloud) {
  globalThis.indexedDB = new IDBFactory();
  const store = createStore({ client: cloud.client() });
  await store.init();
  t.after(() => store.destroy());
  return store;
}

async function picture() {
  return { id: crypto.randomUUID(), blob: new Blob([await readFile(new URL('./photo-fixture.jpg', import.meta.url))], { type: 'image/jpeg' }), width: 4, height: 3 };
}

const titles = store => store.list().map(schedule => schedule.title).sort();

test('claiming twice adds each device draft once and stops offering it', async t => {
  const cloud = backend(), store = await device(t, cloud);
  await store.save(createRoutine('bedtime'));
  await store.save(createRoutine('home'));
  await store.signIn('owner@example.invalid', 'synthetic');
  assert.equal(await store.hasGuestDrafts(), true);
  assert.deepEqual(await store.claimGuestDrafts(), { added: 2, alreadyInAccount: 0, missingPictures: 0, unreadable: 0 });
  assert.equal(await store.hasGuestDrafts(), false);
  assert.deepEqual(await store.claimGuestDrafts(), { added: 0, alreadyInAccount: 0, missingPictures: 0, unreadable: 0 });
  assert.deepEqual(titles(store), ['Coming home', 'Our bedtime']);
  await store.sync();
  assert.equal(cloud.rows.size, 2);
});

test('claiming never removes the device copy of a draft', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('morning'); plan.title = 'Only on this phone';
  await store.save(plan);
  await store.signIn('owner@example.invalid', 'synthetic');
  await store.claimGuestDrafts();
  await store.signOut();
  assert.deepEqual(store.get(plan.id), validateSchedule(plan));
});

test('a routine already copied by the earlier claim is recognised, not duplicated', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('bedtime'); plan.title = 'Claimed before this fix';
  await store.save(plan);
  await store.signIn('owner@example.invalid', 'synthetic');
  // The previous implementation saved a re-identified copy with the same content.
  const legacyCopy = duplicateSchedule(plan); legacyCopy.title = plan.title;
  await store.save(legacyCopy);
  assert.equal(await store.hasGuestDrafts(), false, 'no repeat prompt for content already in the account');
  assert.deepEqual(await store.claimGuestDrafts(), { added: 0, alreadyInAccount: 1, missingPictures: 0, unreadable: 0 });
  assert.equal(store.list().length, 1);
});

test('a draft edited on the device after claiming is offered again; the account copy is untouched', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('home');
  await store.save(plan);
  await store.signIn('owner@example.invalid', 'synthetic');
  await store.claimGuestDrafts();
  const [accountCopy] = store.list();
  await store.signOut();
  const edited = store.get(plan.id); edited.steps[0].label = 'Shoes off at the door';
  await store.save(edited);
  await store.signIn('owner@example.invalid', 'synthetic');
  assert.equal(await store.hasGuestDrafts(), true);
  assert.equal((await store.claimGuestDrafts()).added, 1);
  const labels = store.list().map(schedule => schedule.steps[0].label).sort();
  assert.deepEqual(labels, ['Shoes and socks off', 'Shoes off at the door']);
  assert.deepEqual(store.get(accountCopy.id), accountCopy);
});

test('claimed pictures upload once and an uploaded account picture is not downgraded', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const plan = createRoutine('bedtime'), photo = await picture();
  await store.putPhoto(photo);
  plan.steps[1].picture = { kind: 'photo', assetId: photo.id, crop: { x: .3, y: .6, zoom: 1.4 } };
  await store.save(plan);
  await store.signIn('owner@example.invalid', 'synthetic');
  await store.claimGuestDrafts(); await store.sync();
  assert.equal(cloud.photos.size, 1); assert.equal(cloud.uploads, 1);
  await store.signOut();
  const edited = store.get(plan.id); edited.title = 'Bedtime, revised';
  await store.save(edited);
  await store.signIn('owner@example.invalid', 'synthetic');
  assert.equal((await store.claimGuestDrafts()).added, 1);
  await store.sync();
  assert.equal(cloud.uploads, 1, 'the shared picture was already uploaded');
  assert.equal(cloud.rows.size, 2);
  const copy = store.list().find(schedule => schedule.title === 'Bedtime, revised');
  assert.deepEqual(copy.steps[1].picture, validateSchedule(plan).steps[1].picture);
  assert.deepEqual(await (await store.getPhoto(photo.id)).blob.arrayBuffer(), await photo.blob.arrayBuffer());
});

test('a draft with a missing picture stays on the device and does not block the others', async t => {
  const cloud = backend(), store = await device(t, cloud);
  const broken = createRoutine('home'); broken.title = 'Picture went missing';
  broken.steps[0].picture = { kind: 'photo', assetId: crypto.randomUUID(), crop: { x: .5, y: .5, zoom: 1 } };
  await store.save(broken);
  await store.save(createRoutine('bedtime'));
  await store.signIn('owner@example.invalid', 'synthetic');
  assert.deepEqual(await store.claimGuestDrafts(), { added: 1, alreadyInAccount: 0, missingPictures: 1, unreadable: 0 });
  assert.deepEqual(titles(store), ['Our bedtime']);
  assert.equal(await store.hasGuestDrafts(), true, 'the unadded draft is still offered');
  await store.signOut();
  assert.ok(store.get(broken.id), 'the draft with the missing picture is untouched');
});

test('two simultaneous claims add each draft once', async t => {
  const cloud = backend(), store = await device(t, cloud);
  await store.save(createRoutine('bedtime'));
  await store.save(createRoutine('morning'));
  await store.signIn('owner@example.invalid', 'synthetic');
  const [first, second] = await Promise.all([store.claimGuestDrafts(), store.claimGuestDrafts()]);
  assert.equal(first.added + second.added, 2);
  assert.equal(store.list().length, 2);
});

test('another account on the same device is still offered the drafts', async t => {
  const cloud = backend(), store = await device(t, cloud);
  await store.save(createRoutine('bedtime'));
  await store.signIn('owner@example.invalid', 'synthetic');
  await store.claimGuestDrafts();
  await store.signOut();
  await store.signIn('other@example.invalid', 'synthetic');
  assert.equal(await store.hasGuestDrafts(), true);
  assert.equal((await store.claimGuestDrafts()).added, 1);
  assert.equal(store.list().length, 1);
});
