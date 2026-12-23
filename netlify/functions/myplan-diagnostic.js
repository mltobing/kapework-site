/* netlify/functions/myplan-diagnostic.js
 *
 * Receives content-free My Plan problem codes (see
 * apps/create/myplan/src/diagnostics.js) and records them in app_errors so the
 * owner can see failures that would otherwise stay silent on family devices.
 *
 * Privacy: the body must contain EXACTLY the known fields below. Free text,
 * identifiers, schedule content, URLs and service error messages are rejected,
 * not stored. The client IP is used only for the in-memory rate limit; the user
 * agent is reduced to a coarse platform family.
 *
 * Required env vars: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 */

const { createClient } = require('@supabase/supabase-js');
const { getCorsHeaders, handlePreflight, checkRateLimit, getClientIp, requireEnvVars } = require('./_utils');

const RATE_LIMIT = 30;
const MAX_BODY_BYTES = 1024;
const ALLOWED_ORIGIN_RE = /^https:\/\/([\w-]+\.)?kapework\.com$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

// Keep in step with DIAGNOSTIC_CODES in apps/create/myplan/src/diagnostics.js
// (a test asserts both lists match).
const CODES = new Set([
  'local.open_failed', 'local.save_failed',
  'sync.auth', 'sync.unknown', 'sync.rejected', 'sync.missing', 'sync.unreadable', 'sync.newer_document',
  'claim.not_added', 'pdf.failed', 'cleanup.failed', 'erase.failed',
]);
const FIELDS = ['code', 'version', 'status', 'count', 'online', 'signedIn'];

const isInt = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;

function validPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (keys.length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(body, field))) return null;
  if (!CODES.has(body.code) || typeof body.version !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.version)) return null;
  if (!isInt(body.status, 599) || !isInt(body.count, 1000)) return null;
  if (typeof body.online !== 'boolean' || typeof body.signedIn !== 'boolean') return null;
  return body;
}

function platformOf(userAgent = '') {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return 'ios';
  if (/Android/i.test(userAgent)) return 'android';
  if (/Macintosh|Mac OS X/i.test(userAgent)) return 'mac';
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Linux|CrOS/i.test(userAgent)) return 'linux';
  return 'other';
}

function header(event, name) {
  const headers = event.headers || {};
  return headers[name] ?? headers[name.toLowerCase()] ?? '';
}

exports.handler = async (event) => {
  const preflight = handlePreflight(event);
  if (preflight) return preflight;
  const origin = header(event, 'origin');
  const corsHeaders = getCorsHeaders(origin);
  if (event.httpMethod !== 'POST') return { statusCode: 405, headers: corsHeaders, body: '' };

  // Same-origin beacons may omit Origin; then require the browser's own
  // same-origin marker. Anything else is refused.
  const allowed = origin ? ALLOWED_ORIGIN_RE.test(origin) : header(event, 'sec-fetch-site') === 'same-origin';
  if (!allowed) return { statusCode: 403, headers: corsHeaders, body: '' };

  if (!checkRateLimit(`myplan-diagnostic:${getClientIp(event)}`, RATE_LIMIT)) {
    return { statusCode: 429, headers: corsHeaders, body: '' };
  }

  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return { statusCode: 413, headers: corsHeaders, body: '' };
  let body;
  try { body = JSON.parse(raw); } catch { return { statusCode: 400, headers: corsHeaders, body: '' }; }
  const payload = validPayload(body);
  if (!payload) return { statusCode: 400, headers: corsHeaders, body: '' };

  try {
    requireEnvVars('SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY');
  } catch {
    console.error('[myplan-diagnostic] configuration error');
    return { statusCode: 503, headers: corsHeaders, body: '' };
  }

  const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { error } = await supabase.from('app_errors').insert({
    source: 'myplan',
    message: payload.code,
    detail: {
      version: payload.version, status: payload.status, count: payload.count,
      online: payload.online, signedIn: payload.signedIn, platform: platformOf(header(event, 'user-agent')),
    },
  });
  if (error) {
    // Do not recurse into app_errors; the code alone is enough for function logs.
    console.error('[myplan-diagnostic] insert failed', error.code || 'unknown');
    return { statusCode: 503, headers: corsHeaders, body: '' };
  }
  return { statusCode: 204, headers: corsHeaders, body: '' };
};

exports._test = { CODES, validPayload, platformOf };
