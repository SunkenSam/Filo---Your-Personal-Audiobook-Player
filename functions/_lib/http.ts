import { sha256Hex } from './crypto';
import type { AuthEnv, D1Database } from './types';

export const SESSION_COOKIE_NAME = 'folio_session';
export const NONCE_COOKIE_NAME = 'folio_oauth_nonce';
export const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function isAuthConfigured(env: AuthEnv): boolean {
  return Boolean(
    env.DB &&
      env.GOOGLE_CLIENT_ID?.trim() &&
      env.GOOGLE_CLIENT_SECRET?.trim() &&
      env.TOKEN_ENCRYPTION_KEY &&
      env.TOKEN_ENCRYPTION_KEY.trim().length >= 32
  );
}

/**
 * Determine canonical origin safely.
 * Uses `env.APP_ORIGIN` if configured, otherwise the incoming request's origin.
 */
export function getCanonicalOrigin(request: Request, env: AuthEnv): string {
  const configured = env.APP_ORIGIN?.trim();
  if (configured) {
    try {
      return new URL(configured).origin;
    } catch {
      // fall back to request origin
    }
  }
  return new URL(request.url).origin;
}

export function isSecureOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return u.protocol === 'https:';
  } catch {
    return true;
  }
}

export function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get('Cookie');
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

export function buildCookieHeader(
  name: string,
  value: string,
  options: {
    maxAge: number;
    path: string;
    secure: boolean;
    sameSite?: 'Lax' | 'Strict' | 'None';
  }
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    'HttpOnly',
    `SameSite=${options.sameSite ?? 'Lax'}`,
  ];
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

/**
 * Strictly restrict redirect destinations to safe relative app paths only (prevents open redirects).
 */
export function sanitizeReturnTo(raw: string | null): string {
  if (!raw) return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/';
  }
  // Never redirect back into /api/
  if (trimmed.startsWith('/api/')) return '/';
  return trimmed;
}

/**
 * Strict CSRF check for cookie-authenticated state-changing requests (POST).
 * Validates that Origin matches the canonical app origin (or Referer origin if Origin is absent).
 */
export function verifySameOriginRequest(request: Request, env: AuthEnv): boolean {
  const expectedOrigin = getCanonicalOrigin(request, env);
  const originHeader = request.headers.get('Origin');
  if (originHeader) {
    return originHeader === expectedOrigin;
  }
  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Build strict CORS headers only when the request Origin matches APP_ORIGIN.
 * Never returns Access-Control-Allow-Origin: * on authenticated routes.
 */
export function buildCorsHeaders(request: Request, env: AuthEnv): Record<string, string> {
  const expectedOrigin = getCanonicalOrigin(request, env);
  const reqOrigin = request.headers.get('Origin');
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin, Cookie',
  };
  if (reqOrigin && reqOrigin === expectedOrigin) {
    headers['Access-Control-Allow-Origin'] = expectedOrigin;
    headers['Access-Control-Allow-Credentials'] = 'true';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Requested-With';
  }
  return headers;
}

export function jsonResponse(
  body: unknown,
  status: number,
  request: Request,
  env: AuthEnv,
  extraHeaders?: Record<string, string | string[]>
): Response {
  const headers = new Headers(buildCorsHeaders(request, env));
  headers.set('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function redirectResponse(
  location: string,
  extraCookies: string[] = []
): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  for (const c of extraCookies) {
    headers.append('Set-Cookie', c);
  }
  return new Response(null, { status: 302, headers });
}

export function handleOptionsPreflight(request: Request, env: AuthEnv): Response {
  const expectedOrigin = getCanonicalOrigin(request, env);
  const reqOrigin = request.headers.get('Origin');
  if (reqOrigin && reqOrigin !== expectedOrigin) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: buildCorsHeaders(request, env),
  });
}

/**
 * Lightweight fixed-window rate limiter backed by D1 (parameterized queries only).
 * Keyed by SHA-256(route + client IP) so raw IPs are not stored in D1.
 */
export async function checkRateLimit(
  db: D1Database,
  request: Request,
  routeKey: string,
  maxRequests: number,
  windowMs = 60_000
): Promise<{ allowed: boolean; retryAfterSec: number }> {
  const ip =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const bucketKey = await sha256Hex(`${routeKey}:${ip}`);

  try {
    const existing = await db
      .prepare('SELECT window_start, count FROM rate_limits WHERE bucket_key = ?')
      .bind(bucketKey)
      .first<{ window_start: number; count: number }>();

    if (!existing || existing.window_start !== windowStart) {
      await db
        .prepare(
          'INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (?, ?, 1) ' +
            'ON CONFLICT(bucket_key) DO UPDATE SET window_start = excluded.window_start, count = 1'
        )
        .bind(bucketKey, windowStart)
        .run();
      // Opportunistically clean old rate-limit buckets
      if (Math.random() < 0.05) {
        await db
          .prepare('DELETE FROM rate_limits WHERE window_start < ?')
          .bind(now - windowMs * 5)
          .run();
      }
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing.count >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    await db
      .prepare('UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ? AND window_start = ?')
      .bind(bucketKey, windowStart)
      .run();

    return { allowed: true, retryAfterSec: 0 };
  } catch {
    // Fail open if rate_limits table hasn't been migrated yet, so auth doesn't hard-crash
    return { allowed: true, retryAfterSec: 0 };
  }
}
