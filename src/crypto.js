// ===========================================================================
// ChatGPT Enhanced - Crypto Module
// Real encryption using Web Crypto API (AES-GCM-256) with PBKDF2 key
// derivation. Replaces the previous Base64 "encoding" which provided zero
// security.
//
// Format: Base64(IV:12 || CT:ciphertext)
// Version tag prefix: "CGPTENC1$" so we can distinguish encrypted from plain.
// ===========================================================================

const ENC_VERSION = 'CGPTENC1$';
const ENC_MAGIC_LEN = ENC_VERSION.length;
const KEY_ITERATIONS = 100000;
const KEY_SALT_PREFIX = 'cgpt_enc_salt';

/**
 * Derive an AES-GCM-256 key from a passphrase using PBKDF2.
 * Each chat gets its own salt so the same passphrase produces different keys.
 */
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

/**
 * Encrypt a string using AES-GCM-256.
 * Returns: CGPTENC1$<base64(salt:16 || iv:12 || ct)>
 * The salt is randomly generated per encryption so identical plaintexts
 * produce different ciphertexts.
 */
export async function encrypt(plaintext, passphrase) {
  if (!plaintext || !passphrase) return plaintext;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt);
  const enc = new TextEncoder();
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, enc.encode(plaintext)
  ));
  // Concatenate salt + iv + ciphertext
  const combined = new Uint8Array(salt.length + iv.length + ct.length);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(ct, salt.length + iv.length);
  return ENC_VERSION + btoa(String.fromCharCode(...combined));
}

/**
 * Decrypt a string produced by encrypt().
 * Returns null if the data is not in our encrypted format or decryption fails.
 */
export async function decrypt(taggedCiphertext, passphrase) {
  if (!taggedCiphertext || !taggedCiphertext.startsWith(ENC_VERSION)) return null;
  try {
    const raw = atob(taggedCiphertext.slice(ENC_MAGIC_LEN));
    const bytes = new Uint8Array([...raw].map(c => c.charCodeAt(0)));
    if (bytes.length < 16 + 12 + 16) return null; // minimum: salt+iv+block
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

/**
 * Check if a string looks like it's in our encrypted format.
 */
export function isEncrypted(str) {
  return typeof str === 'string' && str.startsWith(ENC_VERSION);
}

/**
 * Check if a string looks like valid Base64 (for legacy detection).
 */
export function looksBase64(str) {
  const s = str.replace(/\s+/g, '');
  return s.length >= 8 && /^[A-Za-z0-9+/]+=*$/.test(s) && s.length % 4 === 0;
}

/**
 * Legacy Base64 encode (for backward compat with old locked chats).
 */
export function b64Encode(str) {
  try { return btoa(unescape(encodeURIComponent(str))); }
  catch { return btoa(str); }
}

/**
 * Legacy Base64 decode.
 */
export function b64Decode(str) {
  try { return decodeURIComponent(escape(atob(str.replace(/\s+/g, '')))); }
  catch { return null; }
}

/**
 * Hash a PIN using SHA-256 for storage.
 */
export async function hashPin(pin) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pin));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('');
}
