/**
 * Access rules for the dashboard and API, kept free of Next.js so they can
 * be tested directly. src/middleware.js applies them to every request.
 *
 * - The Razorpay webhook is public: it authenticates each request with an
 *   HMAC signature instead (see app/api/webhooks/route.js).
 * - The cron endpoint also accepts "Authorization: Bearer <CRON_SECRET>".
 * - Everything else needs the operator password over HTTP Basic auth.
 * - Without ADMIN_PASSWORD, a production server refuses to serve anything.
 *   `next dev` stays open so the project can be tried locally.
 */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const WEBHOOK_PATH = '/api/webhooks';
const CRON_PATH = '/api/cron';

const ALLOW = Object.freeze({ allowed: true });
const deny = (status, message, headers = {}) => ({ allowed: false, status, message, headers });

/** Compare two strings without stopping at the first difference. */
function constantTimeEqual(a, b) {
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let difference = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) {
    difference |= left[i] ^ (right[i % (right.length || 1)] ?? 0);
  }
  return difference === 0;
}

function readBasicCredentials(header) {
  if (!header?.startsWith('Basic ')) return null;
  try {
    const bytes = Uint8Array.from(atob(header.slice('Basic '.length)), (c) => c.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    const separator = decoded.indexOf(':');
    if (separator < 0) return null;
    return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

/** Browsers attach Basic credentials automatically, so writes must come from this site. */
function isCrossSite(headers) {
  const fetchSite = headers.get('sec-fetch-site');
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'none';

  const origin = headers.get('origin');
  if (!origin) return false;
  try {
    return new URL(origin).host !== headers.get('host');
  } catch {
    return true;
  }
}

/**
 * @param {{ method: string, pathname: string, headers: Headers, env?: object }} request
 * @returns {{ allowed: true } | { allowed: false, status: number, message: string, headers: object }}
 */
export function checkAccess({ method, pathname, headers, env = process.env }) {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (path === WEBHOOK_PATH) return ALLOW;

  const authorization = headers.get('authorization') || '';
  if (path === CRON_PATH && env.CRON_SECRET && constantTimeEqual(authorization, `Bearer ${env.CRON_SECRET}`)) {
    return ALLOW;
  }

  // The sweep changes data even though schedulers call it with GET.
  const changesData = !SAFE_METHODS.has(method) || path === CRON_PATH;
  if (changesData && isCrossSite(headers)) {
    return deny(403, 'Cross-site requests are not allowed');
  }

  if (!env.ADMIN_PASSWORD) {
    return env.NODE_ENV === 'production'
      ? deny(503, 'ADMIN_PASSWORD is not configured')
      : ALLOW;
  }

  const credentials = readBasicCredentials(authorization);
  const validUser = constantTimeEqual(credentials?.user ?? '', env.ADMIN_USER || 'admin');
  const validPassword = constantTimeEqual(credentials?.password ?? '', env.ADMIN_PASSWORD);
  if (credentials && validUser && validPassword) return ALLOW;

  return deny(401, 'Authentication required', {
    'WWW-Authenticate': 'Basic realm="Recovr", charset="UTF-8"',
  });
}
