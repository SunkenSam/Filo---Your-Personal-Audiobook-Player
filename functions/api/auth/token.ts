import {
  checkRateLimit,
  handleOptionsPreflight,
  isAuthConfigured,
  jsonResponse,
  verifySameOriginRequest,
} from '../../_lib/http';
import { getAuthenticatedSession, refreshGoogleAccessToken } from '../../_lib/oauth';
import type { PagesHandler } from '../../_lib/types';

export const onRequestOptions: PagesHandler = ({ request, env }) =>
  handleOptionsPreflight(request, env);

/**
 * POST /api/auth/token
 * Returns a short-lived Google Drive access token strictly for the authenticated user's session.
 * Audio bytes are never proxied through Cloudflare — the browser uses this token to call Google Drive directly.
 */
export const onRequestPost: PagesHandler = async ({ request, env }) => {
  if (!isAuthConfigured(env) || !env.DB) {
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

  if (!verifySameOriginRequest(request, env)) {
    return jsonResponse(
      { error: 'FORBIDDEN_ORIGIN', message: 'Cross-origin token requests are not allowed.' },
      403,
      request,
      env
    );
  }

  const rl = await checkRateLimit(env.DB, request, 'auth:token', 30, 60_000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: 'RATE_LIMITED', message: 'Too many token requests. Please wait a moment.' },
      429,
      request,
      env,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const session = await getAuthenticatedSession(request, env.DB);
  if (!session) {
    return jsonResponse(
      {
        error: 'UNAUTHENTICATED',
        message: 'Sign in with Google to access Google Drive.',
      },
      401,
      request,
      env
    );
  }

  const refreshed = await refreshGoogleAccessToken(session.userId, env);
  if (!refreshed.ok) {
    return jsonResponse(
      {
        error: refreshed.reauthRequired ? 'REAUTH_REQUIRED' : 'TOKEN_REFRESH_FAILED',
        message: refreshed.message,
      },
      refreshed.status,
      request,
      env
    );
  }

  return jsonResponse(
    {
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt,
    },
    200,
    request,
    env
  );
};
