// "Today's best" follows the player's local calendar day, not the UTC day.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, value),
};
const { getTodayBest, saveTodayBest } = await import('./storage.js');

const originalTZ = process.env.TZ;
const cases = [
  // UTC midnight falls between the first two times; local midnight before the third.
  { tz: 'America/New_York', played: '2026-01-15T23:30:00Z', sameDay: '2026-01-16T00:30:00Z', nextDay: '2026-01-16T05:30:00Z' },
  // Local midnight falls before UTC midnight.
  { tz: 'Asia/Jakarta', played: '2026-01-15T16:00:00Z', sameDay: '2026-01-15T16:59:00Z', nextDay: '2026-01-15T17:01:00Z' },
];

for (const { tz, played, sameDay, nextDay } of cases) {
  test(`today's best resets at local midnight in ${tz}`, t => {
    t.after(() => {
      if (originalTZ === undefined) delete process.env.TZ;
      else process.env.TZ = originalTZ;
    });
    process.env.TZ = tz;
    store.clear();
    t.mock.timers.enable({ apis: ['Date'], now: new Date(played) });
    saveTodayBest(42);

    t.mock.timers.setTime(Date.parse(sameDay));
    assert.equal(getTodayBest(), 42);

    t.mock.timers.setTime(Date.parse(nextDay));
    assert.equal(getTodayBest(), 0);
  });
}
