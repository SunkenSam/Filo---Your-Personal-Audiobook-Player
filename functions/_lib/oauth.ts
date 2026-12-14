import { decryptSecret, encryptSecret, sha256Hex } from './crypto';
import { parseCookies, SESSION_COOKIE_NAME } from './http';
import type { AuthEnv, D1Database } from './types';

export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
export const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
export const OAUTH_SCOPES = ['openid', 'email', 'profile', DRIVE_READONLY_SCOPE];

export interface AuthenticatedSessionRow {
  sessionIdHash: string;
  userId: string;
  email: string;
  displayName: string | null;
  photoUrl: string | null;
  sessionExpiresAt: number;
  lastSeenAt: number;
  hasRefreshToken: boolean;
  accessTokenExpiresAt: number | null;
  refreshIssuedAt: number | null;
}

export async function getAuthenticatedSession(
  request: Request,
  db: D1Database
): Promise<AuthenticatedSessionRow | null> {
  const cookies = parseCookies(request);
  const rawSession = cookies[SESSION_COOKIE_NAME];
  if (!rawSession || rawSession.length < 24) return null;

  const idHash = await sha256Hex(rawSession);
  const now = Date.now();

  const row = await db
    .prepare(
      `SELECT
        s.id_hash AS sessionIdHash,
        s.user_id AS userId,
        s.expires_at AS sessionExpiresAt,
        s.last_seen_at AS lastSeenAt,
        u.email AS email,
        u.display_name AS displayName,
        u.photo_url AS photoUrl,
        t.encrypted_refresh_token AS encryptedRefreshToken,
        t.access_token_expires_at AS accessTokenExpiresAt,
        t.refresh_issued_at AS refreshIssuedAt
      FROM sessions s
      INNER JOIN users u ON u.id = s.user_id
      LEFT JOIN oauth_tokens t ON t.user_id = s.user_id
      WHERE s.id_hash = ? AND s.expires_at > ?`
    )
    .bind(idHash, now)
    .first<{
      sessionIdHash: string;
      userId: string;
      sessionExpiresAt: number;
      lastSeenAt: number;
      email: string;
      displayName: string | null;
      photoUrl: string | null;
      encryptedRefreshToken: string | null;
      accessTokenExpiresAt: number | null;
      refreshIssuedAt: number | null;
    }>();

  if (!row) return null;

  return {
    sessionIdHash: row.sessionIdHash,
    userId: row.userId,
    email: row.email,
    displayName: row.displayName,
    photoUrl: row.photoUrl,
    sessionExpiresAt: row.sessionExpiresAt,
    lastSeenAt: row.lastSeenAt,
    hasRefreshToken: Boolean(row.encryptedRefreshToken),
    accessTokenExpiresAt: row.accessTokenExpiresAt ?? null,
    refreshIssuedAt: row.refreshIssuedAt ?? null,
  };
}

export interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export async function refreshGoogleAccessToken(
  userId: string,
  env: AuthEnv
): Promise<
  | { ok: true; accessToken: string; expiresAt: number }
  | { ok: false; reauthRequired: boolean; status: number; message: string }
> {
  if (!env.DB || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.TOKEN_ENCRYPTION_KEY) {
    return {
      ok: false,
      reauthRequired: false,
      status: 503,
      message: 'Google Drive authentication has not been configured yet.',
    };
  }

  const tokenRow = await env.DB.prepare(
    `SELECT encrypted_refresh_token, encrypted_access_token, access_token_expires_at, scope
     FROM oauth_tokens WHERE user_id = ?`
  )
    .bind(userId)
    .first<{
      encrypted_refresh_token: string;
      encrypted_access_token: string | null;
      access_token_expires_at: number | null;
      scope: string;
    }>();

  if (!tokenRow?.encrypted_refresh_token) {
    return {
      ok: false,
      reauthRequired: true,
      status: 401,
      message: 'Google Drive authorization expired. Please reconnect Google Drive.',
    };
  }

  const now = Date.now();

  // Reuse valid cached access token from D1 (> 90 seconds remaining) to minimize Google token refresh calls
  if (
    tokenRow.encrypted_access_token &&
    tokenRow.access_token_expires_at &&
    tokenRow.access_token_expires_at - now > 90_000
  ) {
    try {
      const cached = await decryptSecret(
        tokenRow.encrypted_access_token,
        env.TOKEN_ENCRYPTION_KEY,
        `access:${userId}`
      );
      if (cached) {
        return {
          ok: true,
          accessToken: cached,
          expiresAt: tokenRow.access_token_expires_at,
        };
      }
    } catch {
      // Fall through to refresh token exchange if cached access token cannot be decrypted
    }
  }

  let refreshToken: string;
  try {
    refreshToken = await decryptSecret(
      tokenRow.encrypted_refresh_token,
      env.TOKEN_ENCRYPTION_KEY,
      `refresh:${userId}`
    );
  } catch {
    await env.DB.prepare('DELETE FROM oauth_tokens WHERE user_id = ?').bind(userId).run();
    return {
      ok: false,
      reauthRequired: true,
      status: 401,
      message: 'Stored authorization could not be verified. Please reconnect Google Drive.',
    };
  }

  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID.trim(),
    client_secret: env.GOOGLE_CLIENT_SECRET.trim(),
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  let googleRes: Response;
  try {
    googleRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch {
    return {
      ok: false,
      reauthRequired: false,
      status: 502,
      message: 'Could not reach Google authorization server. Try again shortly.',
    };
  }

  const data = (await googleRes.json().catch(() => ({}))) as GoogleTokenResponse;

  if (!googleRes.ok || !data.access_token) {
    const errCode = data.error || '';
    const isRevokedOrExpired =
      errCode === 'invalid_grant' ||
      errCode === 'unauthorized_client' ||
      googleRes.status === 400 ||
      googleRes.status === 401;

    if (isRevokedOrExpired) {
      await env.DB.prepare('DELETE FROM oauth_tokens WHERE user_id = ?').bind(userId).run();
      return {
        ok: false,
        reauthRequired: true,
        status: 401,
        message: 'Google Drive authorization expired. Please reconnect Google Drive.',
      };
    }

    return {
      ok: false,
      reauthRequired: false,
      status: 502,
      message: 'Temporary error refreshing Google Drive token. Please try again.',
    };
  }

  const expiresInSec = Math.max(60, Number(data.expires_in) || 3600);
  const expiresAt = now + expiresInSec * 1000;
  const encAccess = await encryptSecret(
    data.access_token,
    env.TOKEN_ENCRYPTION_KEY,
    `access:${userId}`
  );

  // If Google rotated the refresh token, re-encrypt and store the rotated one
  const encRefresh = data.refresh_token
    ? await encryptSecret(data.refresh_token, env.TOKEN_ENCRYPTION_KEY, `refresh:${userId}`)
    : tokenRow.encrypted_refresh_token;

  await env.DB.prepare(
    `UPDATE oauth_tokens
     SET encrypted_refresh_token = ?,
         encrypted_access_token = ?,
         access_token_expires_at = ?,
         scope = ?,
         updated_at = ?
     WHERE user_id = ?`
  )
    .bind(encRefresh, encAccess, expiresAt, data.scope || tokenRow.scope, now, userId)
    .run();

  return {
    ok: true,
    accessToken: data.access_token,
    expiresAt,
  };
}

export async function revokeGoogleTokenBestEffort(token: string): Promise<void> {
  try {
    await fetch(GOOGLE_REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
    });
  } catch {
    // Best-effort revocation; local D1 deletion still proceeds
  }
}
