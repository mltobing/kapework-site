/** Private, offline-first My Plan storage. No content or service errors are logged. */
import { validateSchedule, duplicateSchedule } from './model.js';

const DB_NAME = 'kapework-myplan-v1';
const BUCKET = 'myplan-photos';
const clone = value => structuredClone(value);
const assetIds = schedule => [...new Set([...schedule.steps, schedule.reward].filter(Boolean)
  .map(step => step.picture).filter(p => p?.kind === 'photo').map(p => p.assetId))];
const uuid = () => crypto.randomUUID();
const key = (scope, id) => `${scope}:${id}`;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_BACKUP_BYTES = 80 * 1024 * 1024;
const JOURNAL_PREFIX = 'kapework-myplan-pending-v1:';
// Photo cleanup. A cloud photo is named `<owner>/assets/<uuid>.jpg`.
const ASSET_NAME = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jpg$/i;
const ANY_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// The background sweep leaves photos younger than this alone: another device
// may have uploaded one a moment before saving the routine that uses it, and a
// photo chosen in the crop dialog exists before the routine refers to it.
const SWEEP_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const LIST_PAGE = 1000;
const REMOVE_BATCH = 100;
// Every open My Plan page holds one Web Lock with this prefix, so a page can
// tell whether another tab (whose Undo history this page cannot see) is open.
const TAB_LOCK_PREFIX = `${DB_NAME}:tab:`;
/**
 * Every identifier a stored cloud document could use as a photo, whatever its
 * format version: any UUID anywhere in it. Over-inclusive on purpose (schedule
 * and step IDs are included too), so a document saved by a newer My Plan can
 * never have its photos removed by this one.
 */
const referencedIds = document => new Set((JSON.stringify(document ?? null).match(ANY_UUID) || [])
  .map(id => id.toLowerCase()));
// Legacy drafts predate contentRevision. Their complete content is a collision-
// free fallback, stable when only the acknowledged cloud version changes.
const rowRevision = row => row ? row.contentRevision || `legacy:${JSON.stringify([row.schedule, row.deleted])}` : null;
// Content identity ignoring generated identifiers: an identical routine is
// already "in" an account even when its schedule and step IDs differ.
const contentKey = schedule => JSON.stringify([schedule.title,
  schedule.steps.map(({ label, caption, picture }) => [label, caption, picture]), schedule.reward, schedule.print]);
// A guest draft is offered to an account until that account has received it.
const claimable = (row, owner) => Boolean(row && !row.deleted && !Object.hasOwn(row.claimedBy || {}, owner));

// Every sync failure has a kind. Only a routine that the server definitively
// refuses, that refers to a picture which exists nowhere, or that was saved by a
// newer My Plan is set aside so the other routines can still sync. Account,
// sign-in, connection and unexpected problems stop the whole run, as before.
// Nothing is deleted either way: a set-aside routine stays saved on the device.
const ROW_LEVEL_FAILURES = new Set(['rejected', 'missing', 'unreadable']);
const syncError = (message, kind, httpStatus = 0) => Object.assign(new Error(message), { syncKind: kind, httpStatus });
function httpStatusOf(error, status) {
  for (const value of [status, error?.status, error?.statusCode]) {
    const number = Number(value);
    if (Number.isInteger(number) && number > 0) return number;
  }
  return 0;
}
/** account | auth | network | rejected | missing | unreadable | unknown */
export function classifySyncError(error, status) {
  if (error?.syncKind) return error.syncKind;
  const http = httpStatusOf(error, status), storageCode = Number(error?.statusCode) || 0;
  const code = String(error?.code ?? '');
  if ([401, 403].includes(http) || [401, 403].includes(storageCode) || code === '42501' || /^PGRST30\d$/.test(code)) return 'auth';
  if (code === '22023') return 'rejected';
  if (http === 408 || http === 429 || http >= 500) return 'network';
  if (http >= 400) return 'rejected';
  if (status === 0 || /fetch|network|abort|timeout|offline/i.test(`${error?.name} ${error?.message}`)) return 'network';
  return 'unknown';
}

async function boundedFetch(input, options = {}) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(abort, 20000);
  try { return await fetch(input, { ...options, signal: controller.signal }); }
  finally { clearTimeout(timeout); options.signal?.removeEventListener('abort', abort); }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('schedules', { keyPath: 'key' }).createIndex('scope', 'scope');
      db.createObjectStore('photos', { keyPath: 'key' }).createIndex('scope', 'scope');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('Device storage is unavailable. Export a backup before leaving.'));
    request.onblocked = () => reject(new Error('Close other My Plan tabs, then reload to enable saving.'));
  });
}

function transact(db, store, mode, action) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    let request;
    try { request = action(tx.objectStore(store)); } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = tx.onabort = () => reject(new Error('Device storage is full or unavailable. Export a backup before leaving.'));
  });
}

async function checkPhoto(asset) {
  if (!asset || !/^[0-9a-f-]{36}$/i.test(asset.id) || !(asset.blob instanceof Blob)
    || asset.blob.type !== 'image/jpeg' || !asset.blob.size || asset.blob.size > MAX_PHOTO_BYTES
    || !Number.isInteger(asset.width) || !Number.isInteger(asset.height)
    || asset.width < 1 || asset.height < 1 || asset.width > 4096 || asset.height > 4096) {
    throw new Error('This picture could not be saved. Choose a smaller JPEG photo.');
  }
  const signature = new Uint8Array(await asset.blob.slice(0, 3).arrayBuffer());
  if (signature[0] !== 255 || signature[1] !== 216 || signature[2] !== 255) throw new Error('The picture is not a valid JPEG.');
  const size = await imageDimensions(asset.blob);
  if (size.width !== asset.width || size.height !== asset.height) throw new Error('The picture dimensions do not match.');
  return asset;
}

async function imageDimensions(blob) {
  // Inspect JPEG SOF before decoding, including for untrusted backups. This
  // rejects decompression bombs without allocating a huge image/canvas.
  if (blob.size > MAX_PHOTO_BYTES) throw new Error('This picture is too large.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 255) break;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = bytes[offset] * 256 + bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) break;
    if ([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      const height = bytes[offset + 3] * 256 + bytes[offset + 4];
      const width = bytes[offset + 5] * 256 + bytes[offset + 6];
      if (width > 0 && height > 0 && width <= 4096 && height <= 4096) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error('This picture could not be opened. Choose a JPEG photo up to 4096 pixels across.');
}

function blobBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('The backup could not read a picture. Try again.'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Callbacks contain app state only, never credentials. onChange is
 * {type:'saved'|'refresh'|'removed'|'auth'|'conflict',id?,schedule?}.
 * Save resolves after IndexedDB commits; cloud completion is reported separately.
 */
export function createStore({ onChange = () => {}, onStatus = () => {}, onConflict = () => {},
  onAuth = () => {}, onDiagnostic = () => {}, client: suppliedClient, dataClientFactory } = {}) {
  let db, client = suppliedClient, session = null, scope = 'guest';
  let accountEpoch = 0, makeDataClient = dataClientFactory;
  let cache = new Map(), writes = Promise.resolve(), syncing = null, syncTimer;
  let authSubscription, channel, destroyed = false, initialized = false, localError = false;
  let latestStatus = { state: 'local', message: 'Saved on this device' };
  let pendingLocalWrites = 0, syncProblem = null;
  const journalTab = uuid();
  let journalSequence = 0;
  // Photo cleanup state for the current account scope (reset on account change).
  // pendingRelease: photos of routines deleted here or on another device, waiting
  // for a clean sync. seenRefs: every photo referenced at any time since this
  // page opened; the background sweep never removes these, so Undo keeps working.
  let pendingRelease = new Set(), seenRefs = new Set(), sweptEpoch = -1, cleanupProblem = false;
  let erasing = false, releaseTabLock = null;
  const tabLockName = `${TAB_LOCK_PREFIX}${journalTab}`;
  const noteRefs = schedule => { for (const id of assetIds(schedule)) seenRefs.add(id); };
  const editorStates = new Map(), implicitEditors = new Map();
  const config = globalThis.KapeworkConfig || {};
  const configured = Boolean(suppliedClient || (config.supabaseUrl && config.supabaseAnonKey));

  const status = (state, message) => { latestStatus = { state, message }; onStatus(latestStatus); };
  // Content-free codes only (never text, titles, IDs or raw service errors).
  const diagnose = (code, detail = {}) => { try { onDiagnostic(code, detail); } catch { /* Never affects saving. */ } };
  const waitingStatus = () => {
    const count = syncProblem?.count || 0;
    if (syncProblem?.kind === 'rejected') return ['error', `Saved on this device—${count === 1 ? 'one schedule' : `${count} schedules`} could not sync. ${count === 1 ? 'It stays' : 'They stay'} safe here; export a backup to keep a copy.`];
    if (syncProblem?.kind === 'auth') return ['error', 'Saved on this device—waiting to sync. Sign in again to continue.'];
    if (syncProblem?.kind === 'network') return ['local', 'Saved on this device—waiting to sync. Check your connection.'];
    if (syncProblem) return ['local', 'Saved on this device—waiting to sync. Check your connection or sign in again.'];
    return ['local', 'Saved on this device—waiting to sync'];
  };
  const reportLocal = () => {
    if (localError) return;
    if (pendingLocalWrites) status('saving', 'Saving…');
    else if (!session) status('local', 'Saved on this device');
    else if ([...cache.values()].some(row => row.dirty)) status(...waitingStatus());
    else if (syncProblem?.kind === 'auth') status('error', 'Saved. Sign in again to get changes from your other devices.');
    else if (syncProblem?.kind === 'newer') status('local', 'Saved. Reload My Plan to open the latest version of every schedule.');
    else if (cleanupProblem) status('saved', 'Saved. Some deleted photos are still waiting to be removed; My Plan will try again.');
    else status('saved', 'Saved');
  };
  const read = (store, id, owner = scope) => transact(db, store, 'readonly', s => s.get(key(owner, id)));
  const readScope = (store, owner = scope) => transact(db, store, 'readonly', s => s.index('scope').getAll(owner));
  const write = (store, row) => transact(db, store, 'readwrite', s => s.put(row));
  const changeRow = (id, owner, change) => new Promise((resolve, reject) => {
    const tx = db.transaction('schedules', 'readwrite');
    const store = tx.objectStore('schedules');
    const request = store.get(key(owner, id));
    let result, failure;
    request.onsuccess = () => {
      try { result = change(request.result, store); }
      catch (error) { failure = error; tx.abort(); }
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(failure || new Error('Device storage is unavailable. Your pending edit is kept for recovery.'));
  });
  const enqueue = action => {
    const next = writes.then(action);
    writes = next.catch(() => {});
    return next;
  };
  const emit = event => { onChange(event); channel?.postMessage({ scope, type: 'changed' }); };
  const scheduleSync = () => {
    clearTimeout(syncTimer);
    if (session && client && !destroyed && !erasing) syncTimer = setTimeout(() => { sync().catch(() => {}); }, 700);
  };
  const requireAuth = owner => {
    if (!session || session.user.id !== owner) throw syncError('Sign in again to sync. Your edits are saved on this device.', 'auth');
  };
  const captureContext = () => ({ owner: scope, epoch: accountEpoch });
  const requireContext = context => {
    if (scope !== context.owner || accountEpoch !== context.epoch
      || (session?.user?.id || 'guest') !== context.owner) {
      throw syncError('The account changed. Reopen the schedule in its original account and try again.', 'account');
    }
  };
  function dataClient(context) {
    requireContext(context); requireAuth(context.owner);
    if (!makeDataClient) return client; // Injected test/service adapter.
    const token = session.access_token;
    if (!token) throw new Error('Sign in again to sync. Your edits are saved on this device.');
    // Each operation keeps its original credential even if Supabase Auth changes
    // accounts while a fetch is queued. No session, refresh timer, or token is
    // persisted by this data-only client; the next operation captures a new token.
    return makeDataClient(config.supabaseUrl, config.supabaseAnonKey, {
      accessToken: async () => token, global: { fetch: boundedFetch },
    });
  }

  function beginEdit(id) {
    const context = captureContext(); requireContext(context);
    const row = cache.get(id);
    const token = Object.freeze({});
    editorStates.set(token, { token, editorId: uuid(), ...context, id,
      revision: rowRevision(row), baseVersion: row?.version || 0,
      baseLocalSeq: row?.localSeq || 0, sourceIds: new Set([id]), journalKey: null, titleRedirects: [] });
    return token;
  }

  function editorFor(id, token) {
    if (!token) {
      token = implicitEditors.get(key(scope, id));
      if (!token || editorStates.get(token)?.epoch !== accountEpoch) {
        token = beginEdit(id); implicitEditors.set(key(scope, id), token);
      }
    }
    const editor = editorStates.get(token);
    if (!editor || !editor.sourceIds.has(id)) throw new Error('Reopen this schedule before editing it.');
    requireContext(editor);
    return editor;
  }

  function advanceEditor(editor, row, titleRedirect = null) {
    if (titleRedirect) editor.titleRedirects.push(titleRedirect);
    editor.sourceIds.add(row.id); editor.id = row.id; editor.revision = rowRevision(row);
    editor.baseVersion = row.version; editor.baseLocalSeq = row.localSeq;
    // Retarget the latest queued journal too. A camera interruption between the
    // first conflict copy and a later queued edit must recover into that copy.
    if (editor.journalKey) try {
      const pending = JSON.parse(globalThis.localStorage.getItem(editor.journalKey));
      if (pending?.editorId === editor.editorId) {
        pending.schedule.id = row.id; pending.baseRevision = editor.revision;
        if (titleRedirect && pending.schedule.title === titleRedirect.from) pending.schedule.title = titleRedirect.to;
        pending.baseVersion = row.version; pending.baseLocalSeq = row.localSeq;
        globalThis.localStorage.setItem(editor.journalKey, JSON.stringify(pending));
      }
    } catch { /* Existing journal remains a safe separate-copy recovery fallback. */ }
  }

  function journalEdit(schedule, owner, editor) {
    const pending = { format: 1, owner, schedule, tab: journalTab,
      sequence: ++journalSequence, requestId: uuid(),
      editorId: editor.editorId, baseRevision: editor.revision,
      baseVersion: editor.baseVersion, baseLocalSeq: editor.baseLocalSeq,
      writtenAt: new Date().toISOString() };
    const journalKey = `${JOURNAL_PREFIX}${owner}:${schedule.id}:${journalTab}:${editor.editorId}`;
    try {
      // Synchronous and text-only: survives a camera handoff before IDB commits.
      globalThis.localStorage.setItem(journalKey, JSON.stringify(pending));
      editor.journalKey = journalKey;
      return { journalKey, pending };
    } catch {
      // IDB may still work when localStorage is unavailable/full. Do not claim
      // durable success until its transaction completes.
      status('saving', 'Saving… keep this page open until saved');
      return null;
    }
  }

  function clearJournal(entry) {
    if (!entry) return;
    try {
      const current = JSON.parse(globalThis.localStorage.getItem(entry.journalKey));
      if (current?.requestId === entry.pending.requestId) globalThis.localStorage.removeItem(entry.journalKey);
    } catch { /* A committed IDB row remains authoritative if cleanup fails. */ }
  }

  async function recoverJournals(owner) {
    const entries = [];
    try {
      const storage = globalThis.localStorage;
      for (let i = 0; i < storage.length; i++) {
        const journalKey = storage.key(i);
        if (!journalKey?.startsWith(`${JOURNAL_PREFIX}${owner}:`)) continue;
        try {
          const pending = JSON.parse(storage.getItem(journalKey));
          if (pending?.format !== 1 || pending.owner !== owner || typeof pending.tab !== 'string'
            || !Number.isSafeInteger(pending.sequence) || !Number.isSafeInteger(pending.baseVersion)
            || !Number.isSafeInteger(pending.baseLocalSeq)
            || pending.sequence < 1 || pending.baseVersion < 0 || pending.baseLocalSeq < 0
            || typeof pending.writtenAt !== 'string' || !Number.isFinite(Date.parse(pending.writtenAt))
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pending.requestId)) continue;
          pending.schedule = validateSchedule(pending.schedule);
          entries.push({ journalKey, pending });
        } catch { /* Ignore malformed journals, never execute their content. */ }
      }
    } catch { return; }
    entries.sort((a, b) => a.pending.writtenAt.localeCompare(b.pending.writtenAt));
    for (const entry of entries) {
      const { pending } = entry;
      const result = await new Promise((resolve, reject) => {
        const tx = db.transaction('schedules', 'readwrite');
        const store = tx.objectStore('schedules');
        const existing = store.get(key(owner, pending.schedule.id));
        let outcome = null;
        existing.onsuccess = () => {
          const old = existing.result;
          const ownWrite = old?.journal?.tab === pending.tab
            && (!pending.editorId || old.journal.editorId === pending.editorId);
          if ((!old?.deleted && old && JSON.stringify(old.schedule) === JSON.stringify(pending.schedule))
            || (ownWrite && old.journal.sequence >= pending.sequence)) return;
          const matchesBase = !old?.deleted && ('baseRevision' in pending
            ? rowRevision(old) === pending.baseRevision
            : (old?.version || 0) === pending.baseVersion && (old?.localSeq || 0) === pending.baseLocalSeq);
          if (matchesBase || (ownWrite && !old.deleted && old.journal.sequence < pending.sequence)) {
            const schedule = pending.schedule;
            const row = { key: key(owner, schedule.id), scope: owner, id: schedule.id,
              schedule, version: old?.version || 0, dirty: true, deleted: false,
              localSeq: (old?.localSeq || 0) + 1, contentRevision: uuid(), updatedAt: pending.writtenAt,
              journal: { tab: pending.tab, sequence: pending.sequence, editorId: pending.editorId } };
            store.put(row); outcome = { type: 'recovered', row };
          } else {
            // Another tab/device committed a different version. Keep it, and
            // recover the interrupted edit under a deterministic separate ID.
            const lookup = store.get(key(owner, pending.requestId));
            lookup.onsuccess = () => {
              if (lookup.result) return;
              const schedule = duplicateSchedule(pending.schedule);
              schedule.id = pending.requestId;
              schedule.title = `${pending.schedule.title.slice(0, 63)} (recovered copy)`;
              const row = { key: key(owner, schedule.id), scope: owner, id: schedule.id,
                schedule, version: 0, dirty: true, deleted: false, localSeq: 1,
                updatedAt: pending.writtenAt, contentRevision: uuid(), journal: { tab: pending.tab, sequence: pending.sequence, editorId: pending.editorId } };
              store.put(row); outcome = { type: 'conflict', row };
            };
          }
        };
        tx.oncomplete = () => resolve(outcome);
        tx.onerror = tx.onabort = () => reject(new Error('Interrupted edits could not be restored. Keep this browser’s data and try again.'));
      });
      clearJournal(entry);
      if (result?.type === 'conflict' && scope === owner && (session?.user?.id || 'guest') === owner) onConflict({ originalId: pending.schedule.id,
        copyId: result.row.id, schedule: clone(result.row.schedule),
        message: 'Recovered an interrupted edit. A newer version was also found, so both schedules are kept.' });
    }
  }

  async function loadScope() {
    const owner = scope;
    const records = await readScope('schedules', owner);
    if (owner === scope) {
      cache = new Map(records.map(row => [row.id, row]));
      for (const row of records) if (!row.deleted) noteRefs(row.schedule);
    }
  }

  async function setSession(next) {
    const nextScope = next?.user?.id || 'guest';
    if ((session?.user?.id || 'guest') !== nextScope) accountEpoch++;
    const epoch = accountEpoch;
    session = next;
    if (scope !== nextScope) {
      await writes;
      if (epoch !== accountEpoch) return;
      scope = nextScope; syncProblem = null;
      pendingRelease = new Set(); seenRefs = new Set(); cleanupProblem = false;
      await recoverJournals(scope);
      if (epoch !== accountEpoch) return;
      await loadScope();
      if (epoch !== accountEpoch) return;
      onChange({ type: 'auth' });
    }
    onAuth(next ? { user: { id: next.user.id, email: next.user.email } } : null);
    reportLocal();
    scheduleSync();
  }

  async function init() {
    db = await openDatabase();
    db.onversionchange = () => db.close();
    try {
      globalThis.navigator?.locks?.request?.(tabLockName, () => new Promise(resolve => { releaseTabLock = resolve; }))
        ?.catch(() => {});
    } catch { /* Without Web Locks, other tabs cannot be detected (see otherTabsOpen). */ }
    await recoverJournals(scope);
    await loadScope();
    // Device drafts never reach the cloud, so their unused photos are cleared
    // here, before this page can hold any Undo history.
    await sweepGuestPhotos();
    if (configured) {
      try {
        if (!client) {
          const { createClient } = await import('/shared/vendor/supabase.js');
          const { getClient } = await import('/shared/auth.js');
          makeDataClient = createClient;
          client = await getClient();
        }
        const { data, error } = await client.auth.getSession();
        if (error) throw error;
        await setSession(data.session);
        const result = client.auth.onAuthStateChange((_event, next) => {
          // Supabase auth callbacks must not await further auth requests.
          setTimeout(() => { setSession(next).catch(() => status('error', 'Could not open this account’s drafts. Reload to try again.')); }, 0);
        });
        authSubscription = result.data.subscription;
      } catch {
        status('local', 'Saved on this device—account saving is unavailable');
      } finally {
        if (typeof location !== 'undefined' && /access_token|refresh_token|error_code|[?&]code=/.test(location.hash + location.search)) {
          history.replaceState(null, '', location.pathname);
        }
      }
    }
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(DB_NAME);
      channel.onmessage = async event => {
        if (destroyed || event.data?.scope !== scope) return;
        await writes;
        if (destroyed) return;
        await loadScope();
        if (destroyed) return;
        onChange({ type: 'refresh' });
        reportLocal();
      };
    }
    globalThis.addEventListener?.('online', scheduleSync);
    globalThis.addEventListener?.('focus', scheduleSync);
    initialized = true;
    if (!configured || !session) reportLocal();
    return api;
  }

  function list() {
    return [...cache.values()].filter(row => !row.deleted)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(row => clone(row.schedule));
  }

  function get(id) {
    const row = cache.get(id);
    return row && !row.deleted ? clone(row.schedule) : null;
  }

  async function save(value, { editSession } = {}) {
    if (!initialized) throw new Error('Saving is not ready yet. Please try again.');
    const schedule = validateSchedule(value);
    const editor = editorFor(schedule.id, editSession);
    if (editor.owner === scope) noteRefs(schedule);
    const capturedTitleRedirects = editor.titleRedirects.length;
    const owner = editor.owner;
    pendingLocalWrites++;
    status('saving', 'Saving…');
    const entry = journalEdit(schedule, owner, editor);
    return enqueue(async () => {
      try {
        const originalId = editor.id;
        const desired = { ...schedule, id: originalId };
        // Only snapshots queued before a redirect inherit its disambiguating
        // title. A later deliberate rename, even back to the original, is kept.
        for (const redirect of editor.titleRedirects.slice(capturedTitleRedirects)) {
          if (desired.title === redirect.from) desired.title = redirect.to;
        }
        const result = await changeRow(originalId, owner, (old, rows) => {
          // Read, compare the editor's baseline, and write under one IDB lock.
          // A BroadcastChannel cache refresh never advances this baseline.
          if (old && !old.deleted && JSON.stringify(old.schedule) === JSON.stringify(desired)) {
            return { row: old, conflict: false, unchanged: true };
          }
          const conflict = Boolean(old?.deleted || rowRevision(old) !== editor.revision);
          const saved = conflict ? { ...desired, id: uuid(), title: desired.title.slice(0, 62) + ' (conflict copy)' } : desired;
          const row = { key: key(owner, saved.id), scope: owner, id: saved.id,
            schedule: saved, version: conflict ? 0 : old?.version || 0,
            dirty: true, deleted: false, localSeq: conflict ? 1 : (old?.localSeq || 0) + 1,
            contentRevision: uuid(), updatedAt: new Date().toISOString(),
            journal: entry ? { tab: entry.pending.tab, sequence: entry.pending.sequence, editorId: editor.editorId } : undefined };
          rows.put(row);
          return { row, conflict, old };
        });
        advanceEditor(editor, result.row, result.conflict ? { from: desired.title, to: result.row.schedule.title } : null);
        clearJournal(entry);
        localError = false;
        if (scope === owner) {
          if (result.old) cache.set(result.old.id, result.old);
          cache.set(result.row.id, result.row);
          if (result.conflict) {
            const event = { source: 'local', originalId, originalTitle: desired.title,
              copyId: result.row.id, schedule: clone(result.row.schedule),
              editSession: editor.token, editSessions: [editor.token],
              message: 'Another tab changed this schedule. Both versions are kept; your edits are in the conflict copy.' };
            onConflict(event);
            emit({ type: 'conflict', id: originalId, schedule: event.schedule });
          } else emit({ type: 'saved', id: result.row.id });
        }
        scheduleSync();
        return clone(result.row.schedule);
      } catch (error) {
        localError = true;
        status('error', 'Not saved: device storage is unavailable. Export a backup before leaving.');
        diagnose('local.save_failed');
        throw error;
      } finally {
        pendingLocalWrites--;
        if (scope === owner) reportLocal();
      }
    });
  }

  async function remove(id, { editSession } = {}) {
    const editor = editorFor(id, editSession);
    const owner = editor.owner;
    pendingLocalWrites++;
    status('saving', 'Saving…');
    return enqueue(async () => {
      try {
        const target = editor.id;
        let released = [];
        const result = await changeRow(target, owner, (old, rows) => {
          if (!old || old.deleted) return { removed: true, row: old };
          if (rowRevision(old) !== editor.revision) return { removed: false, row: old };
          released = assetIds(old.schedule);
          const cleared = { id: target, title: '', steps: [], reward: null, print: old.schedule.print };
          const row = { ...old, schedule: cleared, dirty: true, deleted: true,
            localSeq: old.localSeq + 1, contentRevision: uuid(), updatedAt: new Date().toISOString() };
          rows.put(row); return { removed: true, row };
        });
        if (result.removed && result.row) advanceEditor(editor, result.row);
        if (scope === owner && released.length) {
          for (const id of released) pendingRelease.add(id);
          // Device drafts have no cloud copy: their photos can go straight away.
          // Account photos go once this deletion has synced (see cleanupPhotos).
          if (owner === 'guest') releaseGuestPhotos();
        }
        if (scope === owner) {
          if (result.row) cache.set(result.row.id, result.row);
          if (result.removed) emit({ type: 'removed', id: target });
          else onConflict({ source: 'local-delete', originalId: target, copyId: null,
            editSession: editor.token, editSessions: [], schedule: null,
            message: 'Another tab changed this schedule. Its newer version has been kept instead of deleted.' });
        }
        scheduleSync();
        return result.removed;
      } catch (error) {
        localError = true;
        status('error', 'The schedule could not be deleted. Try again.');
        throw error;
      } finally {
        pendingLocalWrites--;
        if (scope === owner) reportLocal();
      }
    });
  }

  async function duplicate(id) {
    const context = captureContext(); requireContext(context);
    await writes;
    requireContext(context);
    const original = get(id);
    if (!original) throw new Error('This schedule is no longer available.');
    const copy = await save(duplicateSchedule(original));
    requireContext(context);
    return copy;
  }

  async function putPhoto(asset) {
    const context = captureContext(); requireContext(context);
    const owner = context.owner;
    await checkPhoto(asset);
    requireContext(context);
    await enqueue(() => {
      requireContext(context);
      return write('photos', { ...asset, key: key(owner, asset.id), scope: owner, uploaded: false, storedAt: Date.now() });
    });
    requireContext(context);
    return { id: asset.id, blob: asset.blob, width: asset.width, height: asset.height };
  }

  async function getPhoto(id) {
    const context = captureContext(); requireContext(context);
    const owner = context.owner;
    const cached = await read('photos', id, owner);
    requireContext(context);
    if (cached) return { id: cached.id, blob: cached.blob, width: cached.width, height: cached.height };
    requireAuth(owner);
    const transport = dataClient(context);
    const { data, error } = await transport.storage.from(BUCKET).download(`${owner}/assets/${id}.jpg`);
    requireContext(context);
    if (error || !data) throw new Error('This picture is not available offline yet. Reconnect and try again.');
    const dimensions = await imageDimensions(data);
    const asset = await checkPhoto({ id, blob: data, ...dimensions });
    requireContext(context);
    await enqueue(() => {
      requireContext(context);
      return write('photos', { ...asset, key: key(owner, id), scope: owner, uploaded: true });
    });
    requireContext(context);
    return asset;
  }

  // Lists this account's cloud photos once: Map<photo id, upload time in ms>.
  async function listCloudAssets(context, transport) {
    const owner = context.owner, found = new Map();
    for (let offset = 0; ; offset += LIST_PAGE) {
      const { data, error } = await transport.storage.from(BUCKET).list(`${owner}/assets`,
        { limit: LIST_PAGE, offset, sortBy: { column: 'name', order: 'asc' } });
      requireContext(context);
      if (error) throw syncError('Photos could not be checked.', classifySyncError(error), httpStatusOf(error));
      for (const item of data || []) {
        const match = ASSET_NAME.exec(item?.name || '');
        // An unknown upload time counts as "just uploaded", which protects it.
        const created = Date.parse(item?.created_at);
        if (match) found.set(match[1].toLowerCase(), Number.isFinite(created) ? created : Date.now());
      }
      if (!Array.isArray(data) || data.length < LIST_PAGE) return found;
    }
  }

  async function uploadPictures(schedule, context, transport, cloudAssets) {
    const owner = context.owner;
    const ids = assetIds(schedule);
    if (!ids.length) return;
    // Checked against the cloud, not only this device's "uploaded" mark: if a
    // photo was removed elsewhere (for example after its routine was deleted on
    // another device) but this device still has it, it is uploaded again.
    const inCloud = await cloudAssets();
    for (const id of ids) {
      requireContext(context);
      const asset = await read('photos', id, owner);
      requireContext(context);
      if (inCloud.has(id)) {
        if (asset && !asset.uploaded) await write('photos', { ...asset, uploaded: true });
        continue;
      }
      if (!asset) throw syncError('A picture is missing. Keep this device open and try syncing again.', 'missing', 404);
      const path = `${owner}/assets/${id}.jpg`;
      const { error } = await transport.storage.from(BUCKET).upload(path, asset.blob, { contentType: 'image/jpeg', upsert: false });
      requireContext(context);
      // Immutable IDs make a repeated successful upload safe after an interruption.
      if (error && String(error.statusCode || error.status) !== '409' && error.error !== 'Duplicate') {
        throw syncError('A picture could not be uploaded.', classifySyncError(error), httpStatusOf(error));
      }
      inCloud.set(id, Date.now());
      await write('photos', { ...asset, uploaded: true });
    }
  }

  function remoteRecord(remote, owner) {
    let schedule;
    try { schedule = validateSchedule(remote.document); }
    catch { throw syncError('A schedule was saved by a newer version of My Plan. Reload to open it.', 'unreadable'); }
    return { key: key(owner, remote.id), scope: owner, id: remote.id,
      schedule, version: remote.version,
      dirty: false, deleted: remote.deleted, localSeq: 0, contentRevision: uuid(), updatedAt: remote.updated_at };
  }

  async function preserveConflict(local, remote, owner) {
    return enqueue(async () => {
      const result = await changeRow(local.id, owner, (existing, rows) => {
        const latest = existing || local;
        // A different tab may already have acknowledged a newer cloud version.
        if (remote && latest.version > remote.version) return { ignored: true, row: latest };
        if (remote && latest.deleted === remote.deleted
          && JSON.stringify(latest.schedule) === JSON.stringify(remote.document)) {
          const row = { ...latest, version: remote.version, dirty: false, updatedAt: remote.updated_at };
          rows.put(row); return { ignored: true, row };
        }
        const original = remote ? remoteRecord(remote, owner) : null;
        let copy = null;
        if (!latest.deleted) {
          const schedule = { ...clone(latest.schedule), id: uuid(), title: latest.schedule.title.slice(0, 62) + ' (conflict copy)' };
          copy = { ...latest, key: key(owner, schedule.id), id: schedule.id, schedule,
            version: 0, dirty: true, localSeq: 1, contentRevision: uuid(), updatedAt: new Date().toISOString() };
          rows.put(copy);
        }
        if (original) rows.put(original); else rows.delete(key(owner, local.id));
        return { latest, original, copy };
      });
      if (result.ignored) {
        if (scope === owner) cache.set(result.row.id, result.row);
        return;
      }
      const { latest, original, copy } = result;
      const retargeted = [];
      if (copy) for (const editor of editorStates.values()) {
        if (editor.owner === owner && editor.id === local.id && editor.revision === rowRevision(latest)) {
          advanceEditor(editor, copy, { from: latest.schedule.title, to: copy.schedule.title }); retargeted.push(editor.token);
        }
      }
      if (scope === owner) {
        if (original) cache.set(original.id, original); else cache.delete(local.id);
        if (copy) cache.set(copy.id, copy);
        const event = { source: 'cloud', originalId: local.id, originalTitle: latest.schedule.title,
          copyId: copy?.id || null, schedule: copy ? clone(copy.schedule) : null, editSessions: retargeted,
          message: copy ? 'Another device changed this schedule. Both versions are kept; your edits are in the conflict copy.'
            : 'Another device changed this schedule. It has been kept instead of deleted.' };
        onConflict(event);
        emit({ type: 'conflict', id: local.id, schedule: event.schedule });
      }
    });
  }

  async function pushRow(local, context, transport, cloudAssets) {
    const owner = context.owner;
    if (!local.deleted) await uploadPictures(local.schedule, context, transport, cloudAssets);
    requireContext(context);
    const { data, error, status: httpStatus } = await transport.rpc('myplan_save_schedule', {
      p_id: local.id, p_base_version: local.version, p_document: local.schedule, p_deleted: local.deleted,
    });
    requireContext(context);
    if (error || !data) {
      throw syncError('Sync unavailable', classifySyncError(error, httpStatus), httpStatusOf(error, httpStatus));
    }
    if (data.status === 'conflict') { await preserveConflict(local, data.row, owner); return; }
    if (data.status !== 'saved' || !data.row) throw syncError('Unexpected save response', 'unknown');
    await enqueue(async () => {
      const row = await changeRow(local.id, owner, (latest, rows) => {
        if (!latest || latest.version > data.row.version
          || (latest.version === data.row.version && !latest.dirty)) return latest;
        const sameContent = rowRevision(latest) === rowRevision(local);
        const updated = { ...latest, version: data.row.version, dirty: !sameContent,
          updatedAt: sameContent ? data.row.updated_at : latest.updatedAt };
        rows.put(updated); return updated;
      });
      if (row && scope === owner) cache.set(row.id, row);
    });
  }

  async function synchronize(context) {
    const owner = context.owner;
    await writes;
    requireContext(context);
    const transport = dataClient(context);
    const pending = (await readScope('schedules', owner)).filter(row => row.dirty);
    requireContext(context);
    if (pending.length) status('saving', 'Saving…');
    // Routine ID -> the content revision that could not sync in this run.
    const setAside = new Map();
    let newer = 0, inventory = null;
    // One listing per run, shared by every routine that has photos.
    const cloudAssets = () => (inventory ??= listCloudAssets(context, transport)
      .catch(error => { inventory = null; throw error; }));
    for (const local of pending) {
      requireContext(context);
      try { await pushRow(local, context, transport, cloudAssets); }
      catch (error) {
        const kind = classifySyncError(error);
        if (!ROW_LEVEL_FAILURES.has(kind)) throw error;
        // This routine stays saved (and unsynced) on the device; the rest continue.
        setAside.set(local.id, rowRevision(local));
        diagnose(`sync.${kind}`, { status: error.httpStatus || 0 });
      }
    }
    requireContext(context);
    const { data: remoteRows, error, status: httpStatus } = await transport.from('myplan_schedules')
      .select('id,document,version,deleted,updated_at').eq('owner_id', owner);
    requireContext(context);
    if (error) throw syncError('Sync unavailable', classifySyncError(error, httpStatus), httpStatusOf(error, httpStatus));
    for (const remote of remoteRows || []) {
      const unreadable = await enqueue(async () => {
        let row;
        try {
          row = await changeRow(remote.id, owner, (local, rows) => {
            if (local?.dirty || (local && local.version >= remote.version)) return null;
            const incoming = remoteRecord(remote, owner);
            rows.put(incoming);
            if (scope === owner) {
              // Deleted on another device: its photos may now be unused here too.
              if (incoming.deleted && local && !local.deleted) for (const id of assetIds(local.schedule)) pendingRelease.add(id);
              if (!incoming.deleted) noteRefs(incoming.schedule);
            }
            return incoming;
          });
        } catch (failure) {
          // Keep this device's copy unchanged; the others still refresh.
          if (failure?.syncKind === 'unreadable') return true;
          throw failure;
        }
        if (row && scope === owner) {
          cache.set(row.id, row);
          onChange({ type: 'refresh', id: row.id, schedule: row.deleted ? null : clone(row.schedule) });
        }
        return false;
      });
      if (unreadable) newer++;
    }
    if (newer) diagnose('sync.newer_document', { count: newer });
    // Photos are cleaned up only after a completely clean run: nothing set
    // aside, nothing unreadable and nothing still waiting on this device.
    if (scope === owner && !setAside.size && !newer && ![...cache.values()].some(row => row.dirty)) {
      try { await cleanupPhotos(context, transport, remoteRows); cleanupProblem = false; }
      catch (failure) {
        const kind = classifySyncError(failure);
        if (kind === 'account') throw failure;
        // Saving is unaffected; the cleanup is retried after the next clean sync.
        cleanupProblem = true;
        if (kind !== 'network') diagnose('cleanup.failed', { status: failure?.httpStatus || httpStatusOf(failure) });
      }
    }
    if (scope === owner) {
      syncProblem = setAside.size ? { kind: 'rejected', count: setAside.size }
        : newer ? { kind: 'newer', count: newer } : null;
      reportLocal();
      channel?.postMessage({ scope, type: 'changed' });
      // Retry soon only for edits made during this run, never in a tight loop
      // for a routine the server has just refused.
      if ([...cache.values()].some(row => row.dirty && setAside.get(row.id) !== rowRevision(row))) scheduleSync();
    }
  }

  async function sync() {
    clearTimeout(syncTimer);
    if (erasing) return;
    if (syncing) return syncing;
    if (!client || !session || globalThis.navigator?.onLine === false) { reportLocal(); return; }
    const owner = session.user.id;
    const context = captureContext();
    syncing = synchronize(context).catch(error => {
      const kind = classifySyncError(error);
      if (kind === 'account') return; // The new account runs its own sync.
      if (owner === scope) { syncProblem = { kind }; reportLocal(); }
      if (kind === 'auth' || kind === 'unknown') diagnose(`sync.${kind}`, { status: error?.httpStatus || httpStatusOf(error) });
    }).finally(() => {
      syncing = null;
      // A sign-in that joined an old account's in-flight sync still needs its
      // own initial download once that operation has stopped.
      if (session && context.epoch !== accountEpoch) scheduleSync();
    });
    return syncing;
  }

  // True when another My Plan page in this browser is open. Without the Web
  // Locks API (older browsers) other tabs cannot be seen, so this returns false.
  async function otherTabsOpen() {
    const locks = globalThis.navigator?.locks;
    if (!locks?.query) return false;
    try {
      const { held = [] } = await locks.query();
      return held.some(lock => lock?.name?.startsWith(TAB_LOCK_PREFIX) && lock.name !== tabLockName);
    } catch { return true; }
  }

  // Deletes this device's photos for `owner` that no live routine uses and that
  // shouldRemove(photo) selects. References are re-read inside the same
  // transaction, so a routine saved meanwhile always keeps its photos.
  function removeLocalPhotos(owner, shouldRemove) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['schedules', 'photos'], 'readwrite');
      const schedules = tx.objectStore('schedules').index('scope').getAll(owner);
      const photos = tx.objectStore('photos');
      const stored = photos.index('scope').getAll(owner);
      let removed = 0;
      stored.onsuccess = () => {
        const inUse = new Set();
        for (const row of schedules.result || []) if (!row.deleted) for (const id of assetIds(row.schedule)) inUse.add(id);
        for (const photo of stored.result || []) {
          if (!inUse.has(photo.id) && shouldRemove(photo)) { photos.delete(photo.key); removed++; }
        }
      };
      tx.oncomplete = () => resolve(removed);
      tx.onerror = tx.onabort = () => reject(new Error('Device storage is unavailable.'));
    });
  }

  const oldEnough = (time, now) => now - (Number.isFinite(time) ? time : 0) >= SWEEP_MIN_AGE_MS;

  async function sweepGuestPhotos() {
    try {
      if (scope !== 'guest' || await otherTabsOpen()) return;
      const now = Date.now();
      await enqueue(() => removeLocalPhotos('guest', photo => oldEnough(photo.storedAt, now)));
    } catch { /* Best effort; retried next time My Plan opens. */ }
  }

  function releaseGuestPhotos() {
    const released = new Set(pendingRelease);
    enqueue(async () => {
      if (scope !== 'guest') return;
      await removeLocalPhotos('guest', photo => released.has(photo.id));
      for (const id of released) pendingRelease.delete(id);
    }).catch(() => { /* Best effort; the next sweep removes it. */ });
  }

  /**
   * Removes photos that no routine uses any more, in the cloud and on this
   * device. Runs only after a clean sync. Photos of routines deleted since this
   * page opened go straight away. Once per sign-in, when no other My Plan tab is
   * open, it also sweeps older leftovers (for example replaced photos), but
   * never a photo used since this page opened or one younger than a day.
   */
  async function cleanupPhotos(context, transport, remoteRows) {
    const owner = context.owner;
    const full = sweptEpoch !== context.epoch && !(await otherTabsOpen());
    requireContext(context);
    if (!full && !pendingRelease.size) return;
    const released = new Set(pendingRelease);
    const inUse = new Set();
    for (const remote of remoteRows || []) if (!remote.deleted) for (const id of referencedIds(remote.document)) inUse.add(id);
    for (const row of await readScope('schedules', owner)) if (!row.deleted) for (const id of assetIds(row.schedule)) inUse.add(id);
    requireContext(context);
    const now = Date.now();
    const sweepable = (id, time) => released.has(id) || (full && !seenRefs.has(id) && oldEnough(time, now));
    const targets = full
      ? [...(await listCloudAssets(context, transport))].filter(([id, created]) => !inUse.has(id) && sweepable(id, created)).map(([id]) => id)
      : [...released].filter(id => !inUse.has(id));
    for (let i = 0; i < targets.length; i += REMOVE_BATCH) {
      const { error } = await transport.storage.from(BUCKET)
        .remove(targets.slice(i, i + REMOVE_BATCH).map(id => `${owner}/assets/${id}.jpg`));
      requireContext(context);
      if (error) throw syncError('Photos could not be removed.', classifySyncError(error), httpStatusOf(error));
    }
    await enqueue(() => {
      requireContext(context);
      return removeLocalPhotos(owner, photo => !inUse.has(photo.id) && sweepable(photo.id, photo.storedAt));
    });
    for (const id of released) pendingRelease.delete(id);
    if (full) sweptEpoch = context.epoch;
  }

  function wipeLocal(owner) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['schedules', 'photos'], 'readwrite');
      for (const name of ['schedules', 'photos']) {
        const store = tx.objectStore(name);
        const keys = store.index('scope').getAllKeys(owner);
        keys.onsuccess = () => { for (const k of keys.result || []) store.delete(k); };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(new Error('This device’s copy could not be erased. Please try again.'));
    });
  }

  function clearJournals(owner) {
    try {
      const storage = globalThis.localStorage, prefix = `${JOURNAL_PREFIX}${owner}:`, doomed = [];
      for (let i = 0; i < storage.length; i++) if (storage.key(i)?.startsWith(prefix)) doomed.push(storage.key(i));
      for (const journalKey of doomed) storage.removeItem(journalKey);
    } catch { /* No journals can be written without localStorage either. */ }
  }

  /**
   * Erases every routine and photo of the current account (or, signed out, this
   * device's drafts). In the cloud each routine keeps only a content-free
   * deletion marker so other devices remove their copies instead of uploading
   * them again. Resolves { photosPending } when the routines are erased but some
   * cloud photos could not be removed yet (the next clean sync retries them).
   */
  async function eraseAll() {
    if (!initialized) throw new Error('Please wait for My Plan to finish opening, then try again.');
    const context = captureContext(); requireContext(context);
    const owner = context.owner, signedIn = owner !== 'guest';
    if (await otherTabsOpen()) throw new Error('Please close other My Plan tabs, then try again.');
    if (signedIn && globalThis.navigator?.onLine === false) throw new Error('Please connect to the internet to erase your account’s copy, then try again.');
    erasing = true; clearTimeout(syncTimer);
    let photosPending = false;
    try {
      await syncing; await writes;
      requireContext(context);
      if (signedIn) {
        const transport = dataClient(context);
        const { error, status: httpStatus } = await transport.rpc('myplan_erase_all');
        requireContext(context);
        if (error) {
          const kind = classifySyncError(error, httpStatus);
          if (!['network', 'account'].includes(kind)) diagnose('erase.failed', { status: httpStatusOf(error, httpStatus) });
          throw new Error(kind === 'auth' ? 'Please sign in again, then erase.' : 'The erase did not finish. Nothing was removed from this device. Please try again.');
        }
        try {
          const ids = [...(await listCloudAssets(context, transport)).keys()];
          for (let i = 0; i < ids.length; i += REMOVE_BATCH) {
            const { error: removeError } = await transport.storage.from(BUCKET)
              .remove(ids.slice(i, i + REMOVE_BATCH).map(id => `${owner}/assets/${id}.jpg`));
            requireContext(context);
            if (removeError) throw syncError('Photos could not be removed.', classifySyncError(removeError), httpStatusOf(removeError));
          }
        } catch (failure) {
          if (classifySyncError(failure) === 'account') throw failure;
          // The routines no longer refer to these photos, so the normal cleanup
          // removes them after a later sync.
          photosPending = true;
          if (classifySyncError(failure) !== 'network') diagnose('erase.failed', { status: failure?.httpStatus || httpStatusOf(failure) });
        }
      }
      await enqueue(() => { requireContext(context); return wipeLocal(owner); });
      clearJournals(owner);
      if (scope === owner) {
        cache = new Map(); pendingRelease = new Set(); seenRefs = new Set();
        syncProblem = null; cleanupProblem = photosPending;
        sweptEpoch = photosPending ? -1 : context.epoch;
        emit({ type: 'refresh' });
      }
      return { photosPending };
    } finally {
      erasing = false;
      if (scope === owner) reportLocal();
    }
  }

  async function signIn(email, password) {
    if (!client) throw new Error('Account saving is unavailable. Your device drafts are safe.');
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw new Error('Could not sign in. Check your email and password, then try again.');
    await setSession(data.session);
    await sync();
  }

  async function sendMagicLink(email) {
    if (!client) throw new Error('Account saving is unavailable. Your device drafts are safe.');
    if (config.myplanMagicLinkEnabled !== true) throw new Error('Use email and password to sign in. Sign-in links are not enabled for this address yet.');
    const redirect = new URL('./', location.href);
    redirect.hash = ''; redirect.search = '';
    const { error } = await client.auth.signInWithOtp({ email, options: {
      shouldCreateUser: false, emailRedirectTo: redirect.href,
    } });
    // Do not disclose which addresses have accounts. Registration remains closed.
    if (error && (!error.status || error.status === 429 || error.status >= 500)) {
      throw new Error('The sign-in link could not be sent. Wait a minute and try again.');
    }
  }

  async function signOut() {
    await writes;
    if (client) {
      const { error } = await client.auth.signOut({ scope: 'local' });
      if (error) throw new Error('Could not sign out. Try again.');
    }
    await setSession(null);
  }

  // Add one guest draft to an account. The account copy, its pictures and the
  // guest row's "added to this account" mark commit in ONE IndexedDB
  // transaction, so a repeated claim, a second tab or a crash between steps can
  // never add the same draft twice. Nothing is deleted from this device: the
  // guest row stays readable after sign-out. Editing it again writes a fresh row
  // without the mark, so changed content becomes claimable again.
  function claimRow(id, owner) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['schedules', 'photos'], 'readwrite');
      const schedules = tx.objectStore('schedules'), photos = tx.objectStore('photos');
      const guestRequest = schedules.get(key('guest', id));
      const accountRequest = schedules.index('scope').getAll(owner);
      let outcome = { type: 'unchanged' }, failure;
      const fail = error => { failure = error; try { tx.abort(); } catch { /* Already finished. */ } };
      accountRequest.onsuccess = () => {
        try {
          const guest = guestRequest.result;
          if (!claimable(guest, owner)) return;
          const mark = copyId => schedules.put({ ...guest, claimedBy: { ...guest.claimedBy, [owner]: copyId } });
          // Identical content already in the account (including copies made by
          // the earlier copy-only claim) is recognised instead of duplicated.
          const fingerprint = contentKey(guest.schedule);
          const existing = accountRequest.result.find(row => !row.deleted && contentKey(row.schedule) === fingerprint);
          if (existing) { mark(existing.id); outcome = { type: 'present' }; return; }
          let schedule;
          try { schedule = duplicateSchedule(guest.schedule); } catch { outcome = { type: 'unreadable' }; return; }
          schedule.title = guest.schedule.title;
          const ids = assetIds(schedule), pictures = new Map();
          const finish = () => {
            try {
              if ([...pictures.values()].some(p => !p.guest && !p.account)) { outcome = { type: 'missing-picture' }; return; }
              for (const [assetId, p] of pictures) {
                // Never downgrade an account picture already marked as uploaded.
                if (!p.account) photos.put({ ...p.guest, key: key(owner, assetId), scope: owner, uploaded: false });
              }
              const row = { key: key(owner, schedule.id), scope: owner, id: schedule.id, schedule,
                version: 0, dirty: true, deleted: false, localSeq: 1, contentRevision: uuid(),
                updatedAt: new Date().toISOString() };
              schedules.put(row); mark(row.id); outcome = { type: 'added', row };
            } catch (error) { fail(error); }
          };
          if (!ids.length) { finish(); return; }
          let remaining = ids.length;
          for (const assetId of ids) {
            const guestPhoto = photos.get(key('guest', assetId)), accountPhoto = photos.get(key(owner, assetId));
            accountPhoto.onsuccess = () => {
              pictures.set(assetId, { guest: guestPhoto.result, account: accountPhoto.result });
              if (--remaining === 0) finish();
            };
          }
        } catch (error) { fail(error); }
      };
      tx.oncomplete = () => resolve(outcome);
      tx.onerror = tx.onabort = () => reject(failure || new Error('The drafts could not be added. They are still saved on this device.'));
    });
  }

  /** Resolves {added, alreadyInAccount, missingPictures, unreadable}; never removes a guest draft. */
  async function claimGuestDrafts() {
    if (!session) throw new Error('Sign in before saving device drafts to your account.');
    const context = captureContext(); requireContext(context);
    const owner = context.owner;
    const candidates = (await readScope('schedules', 'guest')).filter(row => claimable(row, owner));
    requireContext(context);
    const result = { added: 0, alreadyInAccount: 0, missingPictures: 0, unreadable: 0 };
    for (const candidate of candidates) {
      requireContext(context);
      const outcome = await enqueue(() => { requireContext(context); return claimRow(candidate.id, owner); });
      requireContext(context);
      if (outcome.type === 'added') {
        result.added++;
        if (scope === owner) { cache.set(outcome.row.id, outcome.row); emit({ type: 'saved', id: outcome.row.id }); }
      } else if (outcome.type === 'present') result.alreadyInAccount++;
      else if (outcome.type === 'missing-picture') result.missingPictures++;
      else if (outcome.type === 'unreadable') result.unreadable++;
    }
    if (result.missingPictures || result.unreadable) {
      diagnose('claim.not_added', { count: result.missingPictures + result.unreadable });
    }
    if (scope === owner) reportLocal();
    if (result.added) scheduleSync();
    return result;
  }

  async function hasGuestDrafts() {
    const owner = session?.user?.id;
    const rows = await readScope('schedules', 'guest');
    if (!owner) return rows.some(row => !row.deleted);
    // Best effort from this account's loaded rows; claiming re-checks atomically.
    const inAccount = new Set([...cache.values()].filter(row => !row.deleted && row.scope === owner)
      .map(row => contentKey(row.schedule)));
    return rows.some(row => claimable(row, owner) && !inAccount.has(contentKey(row.schedule)));
  }

  async function exportBackup(value) {
    const context = captureContext(); requireContext(context);
    const schedule = validateSchedule(value);
    const photos = [];
    for (const id of assetIds(schedule)) {
      const asset = await getPhoto(id);
      requireContext(context);
      photos.push({ id, width: asset.width, height: asset.height, jpeg: await blobBase64(asset.blob) });
      requireContext(context);
    }
    const backup = new Blob([JSON.stringify({ format: 'kapework-myplan', version: 1, schedule, photos })], { type: 'application/json' });
    if (backup.size > MAX_BACKUP_BYTES) throw new Error('This backup is too large to restore on a phone. Replace the largest photos with smaller pictures, then export again.');
    return backup;
  }

  async function importBackup(file) {
    const context = captureContext(); requireContext(context);
    if (!file || file.size > MAX_BACKUP_BYTES) throw new Error('Choose a My Plan backup smaller than 80 MB.');
    let backup;
    try { backup = JSON.parse(await file.text()); } catch { throw new Error('This is not a readable My Plan backup.'); }
    requireContext(context);
    if (backup.format !== 'kapework-myplan' || backup.version !== 1 || !Array.isArray(backup.photos) || backup.photos.length > 25) {
      throw new Error('Choose an editable My Plan backup (.myplan.json), not a PDF.');
    }
    const schedule = validateSchedule(backup.schedule);
    const needed = assetIds(schedule), mapping = new Map(), assets = [];
    if (backup.photos.length !== needed.length) throw new Error('The backup has missing or extra pictures.');
    for (const id of needed) {
      const photo = backup.photos.find(p => p?.id === id);
      if (!photo || typeof photo.jpeg !== 'string' || photo.jpeg.length > 7 * 1024 * 1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(photo.jpeg)) {
        throw new Error('The backup contains an unreadable picture.');
      }
      let binary;
      try { binary = atob(photo.jpeg); } catch { throw new Error('The backup contains an unreadable picture.'); }
      const blob = new Blob([Uint8Array.from(binary, char => char.charCodeAt(0))], { type: 'image/jpeg' });
      const dimensions = await imageDimensions(blob);
      if (dimensions.width !== photo.width || dimensions.height !== photo.height) throw new Error('The backup picture dimensions do not match.');
      const asset = await checkPhoto({ id: uuid(), blob, ...dimensions });
      requireContext(context);
      mapping.set(id, asset.id); assets.push(asset);
    }
    schedule.id = uuid();
    schedule.title = `${schedule.title.slice(0, 68)} (restored)`;
    for (const step of [...schedule.steps, schedule.reward].filter(Boolean)) {
      if (step.picture.kind === 'photo') step.picture.assetId = mapping.get(step.picture.assetId);
    }
    // Validate all content before writing any part of the imported schedule.
    validateSchedule(schedule);
    for (const asset of assets) {
      requireContext(context);
      await putPhoto(asset);
    }
    requireContext(context);
    const restored = await save(schedule);
    requireContext(context);
    return restored;
  }

  function destroy() {
    destroyed = true; clearTimeout(syncTimer); authSubscription?.unsubscribe(); channel?.close();
    releaseTabLock?.();
    globalThis.removeEventListener?.('online', scheduleSync);
    globalThis.removeEventListener?.('focus', scheduleSync);
    db?.close();
  }

  const api = { init, list, get, beginEdit, save, remove, duplicate, putPhoto, getPhoto, sync,
    flushLocal: async () => { await writes; },
    flush: async () => { await writes; await sync(); await writes; },
    signIn, sendMagicLink, signOut, claimGuestDrafts, hasGuestDrafts, eraseAll,
    getSession: () => session ? { user: { id: session.user.id, email: session.user.email } } : null,
    getStatus: () => ({ ...latestStatus }), configured, exportBackup, importBackup, destroy };
  return api;
}
