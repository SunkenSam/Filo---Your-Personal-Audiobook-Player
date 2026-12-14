import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];

export interface DriveAuthSnapshot {
  connected: boolean;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  hasToken: boolean;
  mode: 'firebase' | 'gis';
  expiresAt: number | null;
}

let firebaseApp: FirebaseApp | null = null;
let firebaseAuth: Auth | null = null;

// Strictly in-memory token cache — NEVER stored in localStorage or sessionStorage
let cachedAccessToken: string | null = null;
let tokenExpiresAt: number | null = null;
let isSigningIn = false;
let currentMode: 'firebase' | 'gis' = 'firebase';
let currentUser: { email: string | null; displayName: string | null; photoURL: string | null } = {
  email: null,
  displayName: null,
  photoURL: null,
};

const listeners = new Set<(snap: DriveAuthSnapshot) => void>();

function ensureFirebaseAuth(): Auth {
  if (!firebaseApp) {
    firebaseApp = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
  }
  if (!firebaseAuth) {
    firebaseAuth = getAuth(firebaseApp);
  }
  return firebaseAuth;
}

export function getDriveAuthSnapshot(): DriveAuthSnapshot {
  const stillValid =
    !!cachedAccessToken && (tokenExpiresAt === null || Date.now() < tokenExpiresAt - 30_000);
  return {
    connected: stillValid,
    email: currentUser.email,
    displayName: currentUser.displayName,
    photoURL: currentUser.photoURL,
    hasToken: stillValid,
    mode: currentMode,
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

let initialized = false;

export function initDriveAuth(): () => void {
  if (initialized) return () => {};
  initialized = true;
  try {
    const auth = ensureFirebaseAuth();
    return onAuthStateChanged(auth, (user: User | null) => {
      if (user) {
        currentUser = {
          email: user.email,
          displayName: user.displayName,
          photoURL: user.photoURL,
        };
        if (!cachedAccessToken && !isSigningIn && currentMode === 'firebase') {
          cachedAccessToken = null;
          tokenExpiresAt = null;
        }
      } else if (currentMode === 'firebase') {
        cachedAccessToken = null;
        tokenExpiresAt = null;
        currentUser = { email: null, displayName: null, photoURL: null };
      }
      emitAuth();
    });
  } catch {
    return () => {};
  }
}

/**
 * Primary sign-in flow using Firebase Auth + GoogleAuthProvider with drive.readonly scope.
 */
async function signInWithFirebaseDrive(): Promise<string> {
  const auth = ensureFirebaseAuth();
  const provider = new GoogleAuthProvider();
  for (const scope of DRIVE_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({ prompt: 'select_account' });

  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google sign-in did not return a Drive access token.');
    }
    currentMode = 'firebase';
    cachedAccessToken = credential.accessToken;
    // Standard Google OAuth access token lasts ~1 hour
    tokenExpiresAt = Date.now() + 55 * 60_000;
    currentUser = {
      email: result.user.email,
      displayName: result.user.displayName,
      photoURL: result.user.photoURL,
    };
    emitAuth();
    return cachedAccessToken;
  } finally {
    isSigningIn = false;
  }
}

/**
 * Optional Google Identity Services fallback when user provides their own Web Client ID in Settings.
 */
async function loadGisScript(): Promise<void> {
  const win = window as unknown as { google?: { accounts?: { oauth2?: unknown } } };
  if (win.google?.accounts?.oauth2) return;

  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Failed to load Google Identity Services')), {
        once: true,
      });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Google Identity Services'));
    document.head.appendChild(script);
  });
}

async function signInWithCustomGisClient(clientId: string): Promise<string> {
  await loadGisScript();
  const win = window as unknown as {
    google: {
      accounts: {
        oauth2: {
          initTokenClient: (cfg: {
            client_id: string;
            scope: string;
            callback: (resp: { access_token?: string; expires_in?: number; error?: string }) => void;
          }) => { requestAccessToken: (opts?: { prompt?: string }) => void };
        };
      };
    };
  };

  return new Promise<string>((resolve, reject) => {
    const client = win.google.accounts.oauth2.initTokenClient({
      client_id: clientId.trim(),
      scope: DRIVE_SCOPES.join(' '),
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(new Error(resp.error || 'Google Drive sign-in was cancelled.'));
          return;
        }
        currentMode = 'gis';
        cachedAccessToken = resp.access_token;
        tokenExpiresAt = Date.now() + Math.max(60, (resp.expires_in ?? 3500) - 60) * 1000;
        currentUser = {
          email: 'Custom OAuth Client',
          displayName: 'Google Drive Connected',
          photoURL: null,
        };
        emitAuth();
        resolve(resp.access_token);
      },
    });
    client.requestAccessToken({ prompt: '' });
  });
}

export async function signInGoogleDrive(customClientId?: string): Promise<string> {
  if (customClientId && customClientId.trim().length > 10) {
    return signInWithCustomGisClient(customClientId);
  }
  return signInWithFirebaseDrive();
}

export function getDriveAccessToken(): string | null {
  if (!cachedAccessToken) return null;
  if (tokenExpiresAt !== null && Date.now() >= tokenExpiresAt) {
    cachedAccessToken = null;
    tokenExpiresAt = null;
    emitAuth();
    return null;
  }
  return cachedAccessToken;
}

export async function disconnectGoogleDrive(): Promise<void> {
  const tokenToRevoke = cachedAccessToken;
  cachedAccessToken = null;
  tokenExpiresAt = null;
  currentUser = { email: null, displayName: null, photoURL: null };

  if (tokenToRevoke) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
        method: 'POST',
      });
    } catch {
      // ignore network errors on revoke
    }
  }

  try {
    if (firebaseAuth) {
      await firebaseAuth.signOut();
    }
  } catch {
    // ignore
  }
  emitAuth();
}
