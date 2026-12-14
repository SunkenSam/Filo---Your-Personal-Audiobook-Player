import { decryptSecret } from '../../_lib/crypto';
import {
  buildCookieHeader,
  checkRateLimit,
  getCanonicalOrigin,
  handleOptionsPreflight,
  isAuthConfigured,
  isSecureOrigin,
  jsonResponse,
  SESSION_COOKIE_NAME,
  verifySameOriginRequest,
} from '../../_lib/http';
import { getAuthenticatedSession, revokeGoogleTokenBestEffort } from '../../_lib/oauth';
import type { PagesHandler } from '../../_lib/types';

export const onRequestOptions: PagesHandler = ({ request, env }) =>
  handleOptionsPreflight(request, env);

/**
 * POST /api/auth/logout
 * Safely signs out ONLY the caller's session.
 * When `revoke` is true (default), also revokes the caller's Google refresh token and removes
 * their encrypted token record from D1 without touching any other user's data.
 */
export const onRequestPost: PagesHandler = async ({ request, env }) => {
  const origin = getCanonicalOrigin(request, env);
  const clearSessionCookie = buildCookieHeader(SESSION_COOKIE_NAME, '', {
    maxAge: 0,
    path: '/',
    secure: isSecureOrigin(origin),
    sameSite: 'Lax',
  });

  if (!verifySameOriginRequest(request, env)) {
    return jsonResponse(
      { error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin logout requests are not allowed.' },
      403,
      request,
      env
    );
  }

  if (!isAuthConfigured(env) || !env.DB) {
    return jsonResponse({ ok: true }, 200, request, env, {
      'Set-Cookie': clearSessionCookie,
    });
  }

  const rl = await checkRateLimit(env.DB, request, 'auth:logout', 20, 60_000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: 'RATE_LIMITED', message: 'Too many requests.' },
      429,
      request,
      env,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  let revoke = true;
  try {
    const body = (await request.json()) as { revoke?: boolean };
    if (typeof body?.revoke === 'boolean') revoke = body.revoke;
  } catch {
    // Empty body defaults to revoke = true
  }

  const session = await getAuthenticatedSession(request, env.DB);
  if (session) {
    // Always delete the caller's current session
    await env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?')
      .bind(session.sessionIdHash)
      .run();

    if (revoke) {
      // Revoke Google refresh token and delete ONLY this user's token record & sessions
      const tokRow = await env.DB.prepare(
        'SELECT encrypted_refresh_token FROM oauth_tokens WHERE user_id = ?'
      )
        .bind(session.userId)
        .first<{ encrypted_refresh_token: string }>();

      if (tokRow?.encrypted_refresh_token && env.TOKEN_ENCRYPTION_KEY) {
        try {
          const plainRefresh = await decryptSecret(
            tokRow.encrypted_refresh_token,
            env.TOKEN_ENCRYPTION_KEY,
            `refresh:${session.userId}`
          );
          await revokeGoogleTokenBestEffort(plainRefresh);
        } catch {
          // Ignore decrypt errors during cleanup
        }
      }

      await env.DB.prepare('DELETE FROM oauth_tokens WHERE user_id = ?')
        .bind(session.userId)
        .run();
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?')
        .bind(session.userId)
        .run();
    }
  }

  return jsonResponse({ ok: true }, 200, request, env, {
    'Set-Cookie': clearSessionCookie,
  });
};
