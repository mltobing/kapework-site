/**
 * Content-free problem reports for the Kapework owner.
 *
 * A report is one allowlisted code plus small numbers and booleans. It never
 * contains schedule text, titles, names, photos, identifiers, URLs, email
 * addresses or raw service error messages. Each code is sent at most once per
 * page load, and reporting can never throw or delay saving.
 */
export const DIAGNOSTICS_ENDPOINT = '/.netlify/functions/myplan-diagnostic';
// Bump with releases that change sync or storage behaviour.
export const APP_VERSION = '2026-12-11';
export const DIAGNOSTIC_CODES = Object.freeze([
  'local.open_failed', 'local.save_failed',
  'sync.auth', 'sync.unknown', 'sync.rejected', 'sync.missing', 'sync.unreadable', 'sync.newer_document',
  'claim.not_added', 'pdf.failed', 'cleanup.failed', 'erase.failed',
]);

const boundedInteger = (value, max) => {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= max ? number : 0;
};

/** Builds the exact payload sent; exported so tests can prove it is content-free. */
export function diagnosticPayload(code, detail = {}, context = {}) {
  if (!DIAGNOSTIC_CODES.includes(code)) return null;
  return {
    code,
    version: APP_VERSION,
    status: boundedInteger(detail.status, 599),
    count: boundedInteger(detail.count, 1000),
    online: context.online !== false,
    signedIn: context.signedIn === true,
  };
}

function sendToEndpoint(body) {
  // text/plain keeps this a simple same-origin request (no preflight).
  const blob = new Blob([body], { type: 'text/plain' });
  if (globalThis.navigator?.sendBeacon?.(DIAGNOSTICS_ENDPOINT, blob)) return;
  globalThis.fetch?.(DIAGNOSTICS_ENDPOINT, { method: 'POST', body: blob, keepalive: true, credentials: 'omit' })
    .catch(() => { /* Reporting is best effort only. */ });
}

export function createDiagnostics({ send = sendToEndpoint, context = () => ({}) } = {}) {
  const sent = new Set();
  return function report(code, detail) {
    try {
      if (sent.has(code)) return false;
      const payload = diagnosticPayload(code, detail, { online: globalThis.navigator?.onLine, ...context() });
      if (!payload) return false;
      sent.add(code);
      send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };
}
