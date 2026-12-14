import {
  handleOptionsPreflight,
  isAuthConfigured,
  jsonResponse,
} from '../../_lib/http';
import { getAuthenticatedSession } from '../../_lib/oauth';
import type { PagesHandler } from '../../_lib/types';

export const onRequestOptions: PagesHandler = ({ request, env }) =>
  handleOptionsPreflight(request, env);

/**
 * GET /api/auth/session
 * Returns current OAuth configuration status and authenticated user metadata (never returns tokens).
 */
export const onRequestGet: PagesHandler = async ({ request, env }) => {
  if (!isAuthConfigured(env) || !env.DB) {
    return jsonResponse(
      {
        configured: false,
        authenticated: false,
        needsReauth: false,
        user: null,
        reason: 'Google Drive authentication has not been configured yet.',
      },
      200,
      request,
      env
    );
  }

  try {
    const session = await getAuthenticatedSession(request, env.DB);
    if (!session) {
      return jsonResponse(
        {
          configured: true,
          authenticated: false,
          needsReauth: false,
          user: null,
        },
        200,
        request,
        env
      );
    }

    // Gently update last_seen_at at most every 5 minutes to minimize D1 write volume
    const now = Date.now();
    if (now - session.lastSeenAt > 5 * 60_000) {
      await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?')
        .bind(now, session.sessionIdHash)
        .run()
        .catch(() => {});
    }

    return jsonResponse(
      {
        configured: true,
        authenticated: session.hasRefreshToken,
        needsReauth: !session.hasRefreshToken,
        user: {
          email: session.email,
          displayName: session.displayName,
          photoURL: session.photoUrl,
        },
        accessTokenExpiresAt: session.accessTokenExpiresAt,
        refreshIssuedAt: session.refreshIssuedAt,
      },
      200,
      request,
      env
    );
  } catch {
    return jsonResponse(
      {
        configured: false,
        authenticated: false,
        needsReauth: false,
        user: null,
        reason: 'Google Drive authentication database is not initialized yet.',
      },
      200,
      request,
      env
    );
  }
};
