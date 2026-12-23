import { STORAGE, SLUG } from './constants.js';

export function getDeviceId() {
  let id = localStorage.getItem(STORAGE.DEVICE_ID);
  if (!id) {
    id = crypto?.randomUUID?.() ?? String(Math.random()).slice(2);
    localStorage.setItem(STORAGE.DEVICE_ID, id);
  }
  return id;
}

export function getBestScore() {
  return parseInt(localStorage.getItem(STORAGE.BEST_SCORE) ?? '0', 10);
}

export function saveBestScore(score) {
  localStorage.setItem(STORAGE.BEST_SCORE, String(score));
}

/** Local calendar date, so "today's best" resets at the player's midnight. */
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function getTodayBest() {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE.TODAY) ?? '{}');
    return data.date === todayStr() ? (data.best ?? 0) : 0;
  } catch {
    return 0;
  }
}

export function saveTodayBest(score) {
  if (score > getTodayBest()) {
    localStorage.setItem(STORAGE.TODAY, JSON.stringify({ date: todayStr(), best: score }));
  }
}

/** Non-critical — silently swallows all errors. */
export async function pushToCloud(bestScore) {
  try {
    const cfg = window.KapeworkConfig ?? {};
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) return;
    const sb = await (await import('/shared/auth.js')).getClient();
    await sb.from('scores').upsert(
      { slug: SLUG, device_id: getDeviceId(), best_score: bestScore },
      { onConflict: 'slug,device_id' }
    );
  } catch { /* non-critical */ }
}
