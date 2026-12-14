import assert from 'node:assert/strict';
import {
  constantTimeEqual,
  decryptSecret,
  encryptSecret,
  randomToken,
  sha256Base64Url,
  sha256Hex,
} from '../../functions/_lib/crypto';
import {
  buildCookieHeader,
  buildCorsHeaders,
  sanitizeReturnTo,
  verifySameOriginRequest,
} from '../../functions/_lib/http';

async function runSecurityTests() {
  // 1. AES-256-GCM round-trip + per-user AAD isolation
  const key = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const refreshToken = '1//0gFakeRefreshTokenForUnitTestingOnly';
  const enc = await encryptSecret(refreshToken, key, 'refresh:google:user-a');
  assert.ok(enc.startsWith('v1.'), 'encrypted format should include version prefix');
  assert.ok(!enc.includes(refreshToken), 'ciphertext must not contain plaintext token');

  const dec = await decryptSecret(enc, key, 'refresh:google:user-a');
  assert.equal(dec, refreshToken);

  // Cross-user AAD mismatch must fail decryption
  await assert.rejects(
    () => decryptSecret(enc, key, 'refresh:google:user-b'),
    'cross-user AAD swap must be rejected'
  );

  // Wrong key must fail decryption
  const wrongKey = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  await assert.rejects(
    () => decryptSecret(enc, wrongKey, 'refresh:google:user-a'),
    'wrong encryption key must be rejected'
  );

  // 2. PKCE S256 & constant-time compare
  const verifier = randomToken(48);
  const challenge = await sha256Base64Url(verifier);
  assert.ok(challenge.length >= 43);
  assert.equal(constantTimeEqual(await sha256Hex('abc'), await sha256Hex('abc')), true);
  assert.equal(constantTimeEqual(await sha256Hex('abc'), await sha256Hex('abd')), false);

  // 3. Open-redirect sanitization
  assert.equal(sanitizeReturnTo('/'), '/');
  assert.equal(sanitizeReturnTo('/?tab=library'), '/?tab=library');
  assert.equal(sanitizeReturnTo('https://evil.example/phish'), '/');
  assert.equal(sanitizeReturnTo('//evil.example/phish'), '/');
  assert.equal(sanitizeReturnTo('/\\evil.example'), '/');
  assert.equal(sanitizeReturnTo('/api/auth/logout'), '/');

  // 4. Same-origin CSRF & strict CORS validation (never wildcard)
  const env = { APP_ORIGIN: 'https://folio.pages.dev' };
  const goodReq = new Request('https://folio.pages.dev/api/auth/token', {
    method: 'POST',
    headers: { Origin: 'https://folio.pages.dev' },
  });
  const evilReq = new Request('https://folio.pages.dev/api/auth/token', {
    method: 'POST',
    headers: { Origin: 'https://attacker.example' },
  });
  assert.equal(verifySameOriginRequest(goodReq, env), true);
  assert.equal(verifySameOriginRequest(evilReq, env), false);

  const goodCors = buildCorsHeaders(goodReq, env);
  assert.equal(goodCors['Access-Control-Allow-Origin'], 'https://folio.pages.dev');
  const evilCors = buildCorsHeaders(evilReq, env);
  assert.equal(evilCors['Access-Control-Allow-Origin'], undefined);

  // 5. Cookie security flags
  const cookie = buildCookieHeader('folio_session', 'opaque-token', {
    maxAge: 3600,
    path: '/',
    secure: true,
    sameSite: 'Lax',
  });
  assert.ok(cookie.includes('HttpOnly'));
  assert.ok(cookie.includes('Secure'));
  assert.ok(cookie.includes('SameSite=Lax'));

  console.log('All Cloudflare OAuth security & crypto unit tests passed!');
}

runSecurityTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
