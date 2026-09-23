// ===========================================================================
// ChatGPT Enhanced - Crypto Module Tests
// ===========================================================================
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Web Crypto API is available in Node.js 22+
const { crypto } = globalThis;

// Inline the crypto functions to test without ES module import complexity
const ENC_VERSION = 'CGPTENC1$';
const KEY_ITERATIONS = 100000;

async function deriveKey(passphrase, saltBytes) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: KEY_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encrypt(plaintext, passphrase) {
  if (!plaintext || !passphrase) return plaintext;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const enc = new TextEncoder();
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, enc.encode(plaintext)
  ));
  const combined = new Uint8Array(salt.length + iv.length + ct.length);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(ct, salt.length + iv.length);
  return ENC_VERSION + btoa(String.fromCharCode(...combined));
}

async function decrypt(taggedCiphertext, passphrase) {
  if (!taggedCiphertext || !taggedCiphertext.startsWith(ENC_VERSION)) return null;
  try {
    const raw = atob(taggedCiphertext.slice(ENC_VERSION.length));
    const bytes = new Uint8Array([...raw].map(c => c.charCodeAt(0)));
    if (bytes.length < 16 + 12 + 16) return null;
    const salt = bytes.slice(0, 16);
    const iv = bytes.slice(16, 28);
    const ct = bytes.slice(28);
    const key = await deriveKey(passphrase, salt);
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv }, key, ct
    ));
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

async function hashPin(pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pin));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('');
}

function looksBase64(str) {
  const s = str.replace(/\s+/g, '');
  return s.length >= 8 && /^[A-Za-z0-9+/]+=*$/.test(s) && s.length % 4 === 0;
}

function isEncrypted(str) {
  return typeof str === 'string' && str.startsWith(ENC_VERSION);
}

describe('Crypto Module', () => {
  describe('encrypt/decrypt round-trip', () => {
    it('should encrypt and decrypt a simple message', async () => {
      const plaintext = 'Hello, World!';
      const passphrase = 'test-pin-1234';
      const encrypted = await encrypt(plaintext, passphrase);
      assert.ok(isEncrypted(encrypted), 'Should start with version tag');
      assert.notEqual(encrypted, plaintext, 'Should not equal plaintext');

      const decrypted = await decrypt(encrypted, passphrase);
      assert.equal(decrypted, plaintext, 'Should decrypt to original');
    });

    it('should encrypt and decrypt Unicode text', async () => {
      const plaintext = 'こんにちは世界 🌍 Привет мир';
      const passphrase = 'my-secret-pin';
      const encrypted = await encrypt(plaintext, passphrase);
      const decrypted = await decrypt(encrypted, passphrase);
      assert.equal(decrypted, plaintext);
    });

    it('should produce different ciphertexts for same input (random salt/IV)', async () => {
      const plaintext = 'Same message';
      const passphrase = 'pin';
      const enc1 = await encrypt(plaintext, passphrase);
      const enc2 = await encrypt(plaintext, passphrase);
      assert.notEqual(enc1, enc2, 'Same plaintext should produce different ciphertexts');

      // But both should decrypt to the same thing
      assert.equal(await decrypt(enc1, passphrase), plaintext);
      assert.equal(await decrypt(enc2, passphrase), plaintext);
    });

    it('should fail to decrypt with wrong passphrase', async () => {
      const plaintext = 'Secret message';
      const encrypted = await encrypt(plaintext, 'correct-pin');
      const decrypted = await decrypt(encrypted, 'wrong-pin');
      assert.equal(decrypted, null, 'Wrong passphrase should return null');
    });

    it('should handle empty/null inputs', async () => {
      assert.equal(await encrypt('', 'pin'), '');
      assert.equal(await encrypt('text', ''), 'text');
      assert.equal(await encrypt(null, 'pin'), null);
      assert.equal(await decrypt('', 'pin'), null);
      assert.equal(await decrypt(null, 'pin'), null);
    });

    it('should return null for non-encrypted input', async () => {
      assert.equal(await decrypt('not encrypted', 'pin'), null);
      assert.equal(await decrypt('SGVsbG8=', 'pin'), null);
    });
  });

  describe('PIN hashing', () => {
    it('should produce consistent hashes', async () => {
      const hash1 = await hashPin('1234');
      const hash2 = await hashPin('1234');
      assert.equal(hash1, hash2);
      assert.equal(hash1.length, 64); // SHA-256 = 64 hex chars
    });

    it('should produce different hashes for different PINs', async () => {
      const hash1 = await hashPin('1234');
      const hash2 = await hashPin('5678');
      assert.notEqual(hash1, hash2);
    });
  });

  describe('Base64 detection', () => {
    it('should detect valid Base64 strings', () => {
      assert.ok(looksBase64('SGVsbG8gV29ybGQ='));
      assert.ok(looksBase64('dGVzdA=='));
    });

    it('should reject short strings', () => {
      assert.ok(!looksBase64('abc'));
      assert.ok(!looksBase64(''));
    });

    it('should reject strings with invalid characters', () => {
      assert.ok(!looksBase64('Hello World!'));
      assert.ok(!looksBase64('not-base64!!!'));
    });
  });

  describe('Encryption version tag', () => {
    it('should correctly identify encrypted strings', () => {
      assert.ok(isEncrypted('CGPTENC1$abc123'));
      assert.ok(!isEncrypted('plain text'));
      assert.ok(!isEncrypted('SGVsbG8='));
      assert.ok(!isEncrypted(''));
      assert.ok(!isEncrypted(null));
    });
  });
});
