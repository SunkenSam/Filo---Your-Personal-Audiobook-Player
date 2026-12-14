/**
 * Web Crypto helpers for Cloudflare Workers / Pages Functions:
 * - AES-256-GCM authenticated encryption with AAD binding (prevents cross-user token swapping)
 * - SHA-256 hashing for session IDs, OAuth state/nonce, and PKCE S256 challenges
 * - Constant-time byte comparison
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return toHex(new Uint8Array(digest));
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return toBase64Url(new Uint8Array(digest));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const aBytes = textEncoder.encode(a);
  const bBytes = textEncoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

/**
 * Derive/import a 256-bit AES-GCM CryptoKey from `TOKEN_ENCRYPTION_KEY`.
 * Accepts:
 * - 64-character hex string (32 raw bytes)
 * - base64 / base64url string encoding 32 raw bytes
 * - Any high-entropy passphrase (>= 32 chars), deterministically hashed via SHA-256 to 32 bytes
 */
async function importAesKey(secret: string): Promise<CryptoKey> {
  const trimmed = secret.trim();
  if (trimmed.length < 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be at least 32 characters.');
  }

  let keyBytes: Uint8Array;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    keyBytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      keyBytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16);
    }
  } else {
    let decoded: Uint8Array | null = null;
    try {
      const candidate = fromBase64Url(trimmed);
      if (candidate.length === 32) {
        decoded = candidate;
      }
    } catch {
      decoded = null;
    }
    if (decoded) {
      keyBytes = decoded;
    } else {
      const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(trimmed));
      keyBytes = new Uint8Array(digest);
    }
  }

  return crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt plaintext using AES-256-GCM with 96-bit random IV and Associated Authenticated Data (AAD).
 * Format: `v1.<base64url(iv)>.<base64url(ciphertext+tag)>`
 */
export async function encryptSecret(
  plaintext: string,
  secretKey: string,
  aad: string
): Promise<string> {
  const key = await importAesKey(secretKey);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);

  const encrypted = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(aad) as BufferSource,
    },
    key,
    textEncoder.encode(plaintext) as BufferSource
  );

  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

/**
 * Decrypt AES-256-GCM payload and verify both integrity tag and AAD binding.
 */
export async function decryptSecret(
  encoded: string,
  secretKey: string,
  aad: string
): Promise<string> {
  const parts = encoded.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted token format.');
  }
  const iv = fromBase64Url(parts[1]);
  const ciphertext = fromBase64Url(parts[2]);
  if (iv.length !== 12 || ciphertext.length < 17) {
    throw new Error('Corrupted encrypted token payload.');
  }

  const key = await importAesKey(secretKey);
  const decrypted = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: iv as BufferSource,
      additionalData: textEncoder.encode(aad) as BufferSource,
    },
    key,
    ciphertext as BufferSource
  );

  return textDecoder.decode(decrypted);
}
