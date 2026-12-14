export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];

/**
 * Optional override if the auth backend is hosted on a separate Cloudflare Worker domain.
 * Leave unset (empty) when using Cloudflare Pages Functions on the same origin (recommended).
 */
const AUTH_API_BASE = (import.meta.env.VITE_AUTH_API_BASE as string | undefined)?.trim().replace(/\/+$/, '') || '';

function authUrl(path: string): string {
  return `${AUTH_API_BASE}${path}`;
}

export interface DriveAuthSnapshot {
  loading: boolean;
  configured: boolean;
  connected: boolean;
  needsReauth: boolean;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  hasToken: boolean;
  expiresAt: number | null;
  refreshIssuedAt: number | null;
  notice: string | null;
}

// Strictly in-memory short-lived access token cache — NEVER written to localStorage, sessionStorage, or IndexedDB
let cachedAccessToken: string | null = null;
let tokenExpiresAt: number | null = null;
let inflightTokenPromise: Promise<string> | null = null;

let state: Omit<DriveAuthSnapshot, 'hasToken' | 'expiresAt'> = {
  loading: true,
  configured: false,
  connected: false,
  needsReauth: false,
  email: null,
  displayName: null,
  photoURL: null,
  refreshIssuedAt: null,
  notice: null,
};

const listeners = new Set<(snap: DriveAuthSnapshot) => void>();

function hasValidCachedToken(): boolean {
  return Boolean(
    cachedAccessToken && (tokenExpiresAt === null || Date.now() < tokenExpiresAt - 60_000)
  );
}

export function getDriveAuthSnapshot(): DriveAuthSnapshot {
  return {
    ...state,
    hasToken: hasValidCachedToken(),
    expiresAt: tokenExpiresAt,
  };
}

function emitAuth() {
  const snap = getDriveAuthSnapshot();
  for (const fn of listeners) fn(snap);
}

export function subscribeDriveAuth(fn: (snap: DriveAuthSnapshot) => void): () => void {
  listeners.add(fn);
  fn(getDriveAuthSnapshot());
  return () => listeners.delete(fn);
}

function mapAuthErrorCode(code: string): string {
  switch (code) {
    case 'not_configured':
      return 'Google Drive authentication has not been configured yet.';
    case 'access_denied':
      return 'Google sign-in was cancelled or this Gmail account is not listed as an approved Test user.';
    case 'drive_scope_required':
      return 'Read-only Google Drive permission is required to scan and play your audiobooks.';
    case 'state_expired':
    case 'state_mismatch':
      return 'Sign-in session expired or could not be verified. Please try signing in again.';
    case 'rate_limited':
      return 'Too many sign-in attempts. Please wait a minute and try again.';
    case 'missing_refresh_token':
      return 'Google did not issue offline access. Please reconnect and approve access.';
    default:
      return 'Google Drive sign-in could not be completed. Please try again.';
  }
}

interface SessionApiResponse {
  configured?: boolean;
  authenticated?: boolean;
  needsReauth?: boolean;
  reason?: string;
  user?: {
    email?: string | null;
    displayName?: string | null;
    photoURL?: string | null;
  } | null;
  accessTokenExpiresAt?: number | null;
  refreshIssuedAt?: number | null;
}

/**
 * Query Cloudflare Pages Function `/api/auth/session` to restore session state across page reloads.
 * Never throws or crashes if the backend has not been configured yet.
 */
export async function refreshDriveSession(): Promise<DriveAuthSnapshot> {
  try {
    const res = await fetch(authUrl('/api/auth/session'), {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });

    const contentType = res.headers.get('content-type') || '';
    if (!res.ok || !contentType.includes('application/json')) {
      cachedAccessToken = null;
      tokenExpiresAt = null;
      state = {
        ...state,
        loading: false,
        configured: false,
        connected: false,
        needsReauth: false,
        email: null,
        displayName: null,
        photoURL: null,
        refreshIssuedAt: null,
        notice: state.notice || 'Google Drive authentication has not been configured yet.',
      };
      emitAuth();
      return getDriveAuthSnapshot();
    }

    const data = (await res.json()) as SessionApiResponse;
    const configured = Boolean(data.configured);
    const connected = configured && Boolean(data.authenticated);
    const needsReauth = configured && Boolean(data.needsReauth);

    if (!connected) {
      cachedAccessToken = null;
      tokenExpiresAt = null;
    }

    state = {
      ...state,
      loading: false,
      configured,
      connected,
      needsReauth,
      email: data.user?.email ?? null,
      displayName: data.user?.displayName ?? null,
      photoURL: data.user?.photoURL ?? null,
      refreshIssuedAt: data.refreshIssuedAt ?? null,
      notice: !configured
        ? data.reason || 'Google Drive authentication has not been configured yet.'
        : needsReauth
        ? 'Google Drive authorization expired. Reconnect to resume Drive playback — your local library and progress are preserved.'
        : state.notice,
    };
    emitAuth();
    return getDriveAuthSnapshot();
  } catch {
    cachedAccessToken = null;
    tokenExpiresAt = null;
    state = {
      ...state,
      loading: false,
      configured: false,
      connected: false,
      needsReauth: false,
      email: null,
      displayName: null,
      photoURL: null,
      refreshIssuedAt: null,
      notice: state.notice || 'Google Drive authentication has not been configured yet.',
    };
    emitAuth();
    return getDriveAuthSnapshot();
  }
}

let initialized = false;

export function initDriveAuth(): () => void {
  if (initialized) return () => {};
  initialized = true;

  if (typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    const authStatus = url.searchParams.get('auth');
    const authError = url.searchParams.get('auth_error');

    if (authStatus === 'connected') {
      state = { ...state, notice: 'Connected Google Drive' };
      url.searchParams.delete('auth');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    } else if (authError) {
      state = { ...state, notice: mapAuthErrorCode(authError) };
      url.searchParams.delete('auth_error');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }

  void refreshDriveSession();
  return () => {};
}

export function clearDriveAuthNotice(): void {
  if (state.notice !== null) {
    state = { ...state, notice: null };
    emitAuth();
  }
}

/**
 * Initiates the Cloudflare-backed Google OAuth 2.0 Authorization Code + PKCE flow.
 * Navigates cleanly to `/api/auth/login` so Google's External / Testing mode handles authorization.
 */
export async function signInGoogleDrive(): Promise<void> {
  const snap = state.loading ? await refreshDriveSession() : getDriveAuthSnapshot();
  if (!snap.configured) {
    throw new Error('Google Drive authentication has not been configured yet.');
  }

  const returnTo =
    typeof window !== 'undefined' ? `${window.location.pathname}${window.location.hash}` : '/';
  const loginEndpoint = `${authUrl('/api/auth/login')}?return_to=${encodeURIComponent(returnTo)}`;
  window.location.assign(loginEndpoint);
}

/**
 * Synchronous check for a currently valid in-memory access token.
 */
export function getDriveAccessToken(): string | null {
  if (!cachedAccessToken) return null;
  if (tokenExpiresAt !== null && Date.now() >= tokenExpiresAt - 15_000) {
    cachedAccessToken = null;
    tokenExpiresAt = null;
    emitAuth();
    return null;
  }
  return cachedAccessToken;
}

/**
 * Returns a valid short-lived Google Drive access token, transparently renewing it from
 * `/api/auth/token` (backed by the user's encrypted refresh token in D1) only when needed.
 * Concurrent callers share a single in-flight refresh request.
 */
export async function ensureDriveAccessToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && hasValidCachedToken() && cachedAccessToken) {
    return cachedAccessToken;
  }

  if (inflightTokenPromise) {
    return inflightTokenPromise;
  }

  inflightTokenPromise = (async () => {
    try {
      const res = await fetch(authUrl('/api/auth/token'), {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'Folio-Auth',
        },
      });

      const contentType = res.headers.get('content-type') || '';
      const data = contentType.includes('application/json')
        ? ((await res.json().catch(() => ({}))) as {
            accessToken?: string;
            expiresAt?: number;
            error?: string;
            message?: string;
          })
        : {};

      if (res.status === 503 || data.error === 'OAUTH_NOT_CONFIGURED' || !contentType.includes('application/json')) {
        cachedAccessToken = null;
        tokenExpiresAt = null;
        state = {
          ...state,
          loading: false,
          configured: false,
          connected: false,
          needsReauth: false,
          notice: data.message || 'Google Drive authentication has not been configured yet.',
        };
        emitAuth();
        throw new Error('Google Drive authentication has not been configured yet.');
      }

      if (res.status === 401) {
        cachedAccessToken = null;
        tokenExpiresAt = null;
        const reauth = data.error === 'REAUTH_REQUIRED';
        state = {
          ...state,
          loading: false,
          configured: true,
          connected: false,
          needsReauth: reauth,
          notice: reauth
            ? 'Google Drive authorization expired. Reconnect to resume Drive playback — your local library and progress are preserved.'
            : null,
        };
        emitAuth();
        throw new Error('DRIVE_AUTH_REQUIRED');
      }

      if (!res.ok || !data.accessToken) {
        throw new Error(data.message || 'Could not refresh Google Drive access token.');
      }

      cachedAccessToken = data.accessToken;
      tokenExpiresAt = data.expiresAt ?? Date.now() + 55 * 60_000;
      state = {
        ...state,
        loading: false,
        configured: true,
        connected: true,
        needsReauth: false,
      };
      emitAuth();
      return cachedAccessToken;
    } finally {
      inflightTokenPromise = null;
    }
  })();

  return inflightTokenPromise;
}

/**
 * Safely disconnects ONLY the current user's session and revokes their Google OAuth token on the backend.
 * Preserves all local IndexedDB and OPFS library data, bookmarks, and playback progress.
 */
export async function disconnectGoogleDrive(): Promise<void> {
  cachedAccessToken = null;
  tokenExpiresAt = null;

  try {
    await fetch(authUrl('/api/auth/logout'), {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'Folio-Auth',
      },
      body: JSON.stringify({ revoke: true }),
    });
  } catch {
    // Still clear client memory state even if offline
  }

  state = {
    ...state,
    loading: false,
    connected: false,
    needsReauth: false,
    email: null,
    displayName: null,
    photoURL: null,
    refreshIssuedAt: null,
    notice: null,
  };
  emitAuth();
}
