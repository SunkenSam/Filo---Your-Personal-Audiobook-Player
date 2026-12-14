import { encryptSecret, randomToken, sha256Base64Url, sha256Hex } from '../../_lib/crypto';
import {
  buildCookieHeader,
  checkRateLimit,
  getCanonicalOrigin,
  handleOptionsPreflight,
  isAuthConfigured,
  isSecureOrigin,
  jsonResponse,
  NONCE_COOKIE_NAME,
  OAUTH_STATE_TTL_MS,
  redirectResponse,
  sanitizeReturnTo,
} from '../../_lib/http';
import { GOOGLE_AUTH_ENDPOINT, OAUTH_SCOPES } from '../../_lib/oauth';
import type { PagesHandler } from '../../_lib/types';

export const onRequestOptions: PagesHandler = ({ request, env }) =>
  handleOptionsPreflight(request, env);

/**
 * GET /api/auth/login
 * Initiates Google OAuth 2.0 Authorization Code flow with PKCE (S256), CSRF state,
 * browser-bound HttpOnly nonce cookie, and offline access for refresh tokens.
 */
export const onRequestGet: PagesHandler = async ({ request, env }) => {
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode');
  const returnTo = sanitizeReturnTo(url.searchParams.get('return_to'));

  if (!isAuthConfigured(env) || !env.DB || !env.GOOGLE_CLIENT_ID || !env.TOKEN_ENCRYPTION_KEY) {
    if (mode === 'json') {
      return jsonResponse(
        {
          error: 'OAUTH_NOT_CONFIGURED',
          message: 'Google Drive authentication has not been configured yet.',
        },
        503,
        request,
        env
      );
    }
    return redirectResponse(`${returnTo}${returnTo.includes('?') ? '&' : '?'}auth_error=not_configured`);
  }

  const rl = await checkRateLimit(env.DB, request, 'auth:login', 20, 60_000);
  if (!rl.allowed) {
    if (mode === 'json') {
      return jsonResponse(
        { error: 'RATE_LIMITED', message: 'Too many sign-in attempts. Please wait a moment.' },
        429,
        request,
        env,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }
    return redirectResponse(`${returnTo}${returnTo.includes('?') ? '&' : '?'}auth_error=rate_limited`);
  }

  const origin = getCanonicalOrigin(request, env);
  const redirectUri = `${origin}/api/auth/callback`;

  const state = randomToken(32);
  const nonce = randomToken(32);
  const codeVerifier = randomToken(48);

  const [stateHash, nonceHash, codeChallenge] = await Promise.all([
    sha256Hex(state),
    sha256Hex(nonce),
    sha256Base64Url(codeVerifier),
  ]);

  const codeVerifierEnc = await encryptSecret(
    codeVerifier,
    env.TOKEN_ENCRYPTION_KEY,
    `pkce:${stateHash}`
  );

  const now = Date.now();
  const expiresAt = now + OAUTH_STATE_TTL_MS;

  await env.DB.prepare(
    `INSERT INTO oauth_states (state_hash, nonce_hash, code_verifier_enc, return_to, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
    .bind(stateHash, nonceHash, codeVerifierEnc, returnTo, now, expiresAt)
    .run();

  // Opportunistically purge expired OAuth states
  await env.DB.prepare('DELETE FROM oauth_states WHERE expires_at < ?').bind(now).run().catch(() => {});

  const authUrl = new URL(GOOGLE_AUTH_ENDPOINT);
  authUrl.searchParams.set('client_id', env.GOOGLE_CLIENT_ID.trim());
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', OAUTH_SCOPES.join(' '));
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('prompt', 'consent select_account');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const nonceCookie = buildCookieHeader(NONCE_COOKIE_NAME, nonce, {
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
    path: '/api/auth/callback',
    secure: isSecureOrigin(origin),
    sameSite: 'Lax',
  });

  if (mode === 'json') {
    return jsonResponse({ url: authUrl.toString() }, 200, request, env, {
      'Set-Cookie': nonceCookie,
    });
  }

  return redirectResponse(authUrl.toString(), [nonceCookie]);
};
