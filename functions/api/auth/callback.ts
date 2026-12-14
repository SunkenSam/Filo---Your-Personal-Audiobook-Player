import {
  constantTimeEqual,
  decryptSecret,
  encryptSecret,
  randomToken,
  sha256Hex,
} from '../../_lib/crypto';
import {
  buildCookieHeader,
  checkRateLimit,
  getCanonicalOrigin,
  isAuthConfigured,
  isSecureOrigin,
  NONCE_COOKIE_NAME,
  parseCookies,
  redirectResponse,
  sanitizeReturnTo,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
} from '../../_lib/http';
import {
  DRIVE_READONLY_SCOPE,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_USERINFO_ENDPOINT,
  type GoogleTokenResponse,
} from '../../_lib/oauth';
import type { PagesHandler } from '../../_lib/types';

function appendQuery(path: string, key: string, value: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * GET /api/auth/callback
 * Validates Google OAuth response, single-use state + browser-bound nonce cookie (Login CSRF),
 * exchanges authorization code with PKCE verifier, encrypts tokens with AES-256-GCM in D1,
 * rotates session cookie (anti-session-fixation), and redirects back to Folio.
 */
export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const origin = getCanonicalOrigin(request, env);
  const secure = isSecureOrigin(origin);

  const clearNonceCookie = buildCookieHeader(NONCE_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/api/auth/callback',
    secure,
    sameSite: 'Lax',
  });

  if (
    !isAuthConfigured(env) ||
    !env.DB ||
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.TOKEN_ENCRYPTION_KEY
  ) {
    return redirectResponse(appendQuery('/', 'auth_error', 'not_configured'), [clearNonceCookie]);
  }

  const rl = await checkRateLimit(env.DB, request, 'auth:callback', 25, 60_000);
  if (!rl.allowed) {
    return redirectResponse(appendQuery('/', 'auth_error', 'rate_limited'), [clearNonceCookie]);
  }

  const url = new URL(request.url);
  const googleError = url.searchParams.get('error');
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');

  if (googleError) {
    const safeReason = googleError === 'access_denied' ? 'access_denied' : 'oauth_failed';
    return redirectResponse(appendQuery('/', 'auth_error', safeReason), [clearNonceCookie]);
  }

  if (!state || !code || state.length > 256 || code.length > 2048) {
    return redirectResponse(appendQuery('/', 'auth_error', 'invalid_callback'), [clearNonceCookie]);
  }

  // Look up and immediately consume single-use OAuth state in D1
  const stateHash = await sha256Hex(state);
  const stateRow = await env.DB.prepare(
    `SELECT state_hash, nonce_hash, code_verifier_enc, return_to, expires_at
     FROM oauth_states WHERE state_hash = ?`
  )
    .bind(stateHash)
    .first<{
      state_hash: string;
      nonce_hash: string;
      code_verifier_enc: string;
      return_to: string;
      expires_at: number;
    }>();

  await env.DB.prepare('DELETE FROM oauth_states WHERE state_hash = ?').bind(stateHash).run();

  const now = Date.now();
  if (!stateRow || stateRow.expires_at < now) {
    return redirectResponse(appendQuery('/', 'auth_error', 'state_expired'), [clearNonceCookie]);
  }

  const returnTo = sanitizeReturnTo(stateRow.return_to);

  // Verify browser-bound HttpOnly nonce cookie (prevents Login CSRF)
  const cookies = parseCookies(request);
  const cookieNonce = cookies[NONCE_COOKIE_NAME];
  if (!cookieNonce) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'state_mismatch'), [
      clearNonceCookie,
    ]);
  }
  const cookieNonceHash = await sha256Hex(cookieNonce);
  if (!constantTimeEqual(cookieNonceHash, stateRow.nonce_hash)) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'state_mismatch'), [
      clearNonceCookie,
    ]);
  }

  let codeVerifier: string;
  try {
    codeVerifier = await decryptSecret(
      stateRow.code_verifier_enc,
      env.TOKEN_ENCRYPTION_KEY,
      `pkce:${stateHash}`
    );
  } catch {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'state_mismatch'), [
      clearNonceCookie,
    ]);
  }

  const redirectUri = `${origin}/api/auth/callback`;
  const tokenBody = new URLSearchParams({
    code,
    client_id: env.GOOGLE_CLIENT_ID.trim(),
    client_secret: env.GOOGLE_CLIENT_SECRET.trim(),
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });

  let tokenRes: Response;
  try {
    tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString(),
    });
  } catch {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'token_exchange_failed'), [
      clearNonceCookie,
    ]);
  }

  const tokenData = (await tokenRes.json().catch(() => ({}))) as GoogleTokenResponse;
  if (!tokenRes.ok || !tokenData.access_token) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'token_exchange_failed'), [
      clearNonceCookie,
    ]);
  }

  // Verify that Google granted the required read-only Drive scope
  const grantedScopes = (tokenData.scope || '').split(/\s+/).filter(Boolean);
  if (!grantedScopes.includes(DRIVE_READONLY_SCOPE)) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'drive_scope_required'), [
      clearNonceCookie,
    ]);
  }

  // Fetch verified Google user profile (sub, email, name, picture)
  let userInfoRes: Response;
  try {
    userInfoRes = await fetch(GOOGLE_USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
  } catch {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'profile_fetch_failed'), [
      clearNonceCookie,
    ]);
  }

  const profile = (await userInfoRes.json().catch(() => ({}))) as {
    sub?: string;
    email?: string;
    name?: string;
    picture?: string;
  };

  if (!userInfoRes.ok || !profile.sub || !profile.email) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'profile_fetch_failed'), [
      clearNonceCookie,
    ]);
  }

  const userId = `google:${profile.sub}`;
  const expiresInSec = Math.max(60, Number(tokenData.expires_in) || 3600);
  const accessTokenExpiresAt = now + expiresInSec * 1000;

  // Encrypt access token and refresh token with per-user AAD binding
  const encAccessToken = await encryptSecret(
    tokenData.access_token,
    env.TOKEN_ENCRYPTION_KEY,
    `access:${userId}`
  );

  let encRefreshToken: string | null = null;
  let refreshIssuedAt = now;

  if (tokenData.refresh_token) {
    encRefreshToken = await encryptSecret(
      tokenData.refresh_token,
      env.TOKEN_ENCRYPTION_KEY,
      `refresh:${userId}`
    );
  } else {
    // If Google didn't re-issue a refresh token on repeat consent, retain existing one for this user
    const existingTok = await env.DB.prepare(
      'SELECT encrypted_refresh_token, refresh_issued_at FROM oauth_tokens WHERE user_id = ?'
    )
      .bind(userId)
      .first<{ encrypted_refresh_token: string; refresh_issued_at: number }>();
    if (existingTok) {
      encRefreshToken = existingTok.encrypted_refresh_token;
      refreshIssuedAt = existingTok.refresh_issued_at;
    }
  }

  if (!encRefreshToken) {
    return redirectResponse(appendQuery(returnTo, 'auth_error', 'missing_refresh_token'), [
      clearNonceCookie,
    ]);
  }

  // Upsert user and encrypted token record
  await env.DB.prepare(
    `INSERT INTO users (id, google_sub, email, display_name, photo_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       email = excluded.email,
       display_name = excluded.display_name,
       photo_url = excluded.photo_url,
       updated_at = excluded.updated_at`
  )
    .bind(
      userId,
      profile.sub,
      profile.email,
      profile.name ?? null,
      profile.picture ?? null,
      now,
      now
    )
    .run();

  await env.DB.prepare(
    `INSERT INTO oauth_tokens (
       user_id, encrypted_refresh_token, encrypted_access_token,
       access_token_expires_at, scope, refresh_issued_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       encrypted_refresh_token = excluded.encrypted_refresh_token,
       encrypted_access_token = excluded.encrypted_access_token,
       access_token_expires_at = excluded.access_token_expires_at,
       scope = excluded.scope,
       refresh_issued_at = excluded.refresh_issued_at,
       updated_at = excluded.updated_at`
  )
    .bind(
      userId,
      encRefreshToken,
      encAccessToken,
      accessTokenExpiresAt,
      tokenData.scope || DRIVE_READONLY_SCOPE,
      refreshIssuedAt,
      now
    )
    .run();

  // Prevent session fixation: invalidate any previous session cookie held by this browser
  const oldSessionCookie = cookies[SESSION_COOKIE_NAME];
  if (oldSessionCookie) {
    const oldHash = await sha256Hex(oldSessionCookie);
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(oldHash).run();
  }

  // Mint brand-new cryptographically random session token
  const sessionToken = randomToken(32);
  const sessionIdHash = await sha256Hex(sessionToken);
  const ua = request.headers.get('User-Agent') || '';
  const uaHash = ua ? (await sha256Hex(ua)).slice(0, 32) : null;

  await env.DB.prepare(
    `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, user_agent_hash)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(sessionIdHash, userId, now, now + SESSION_TTL_MS, now, uaHash)
    .run();

  // Opportunistically clean expired sessions
  await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run().catch(() => {});

  const sessionCookie = buildCookieHeader(SESSION_COOKIE_NAME, sessionToken, {
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    path: '/',
    secure,
    sameSite: 'Lax',
  });

  return redirectResponse(appendQuery(returnTo, 'auth', 'connected'), [
    clearNonceCookie,
    sessionCookie,
  ]);
};
