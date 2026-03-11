/**
 * ============================================================
 * FILE: src/utils/encryption.js
 * PURPOSE: AES-256-GCM symmetric encryption for sensitive data
 * ============================================================
 *
 * WHY AES-256-GCM?
 *   - AES-256    → Military-grade symmetric encryption (256-bit key)
 *   - GCM mode   → "Galois/Counter Mode" — provides BOTH encryption
 *                  AND authentication (detects tampering)
 *   - Vs AES-CBC → GCM is authenticated; CBC is not. An attacker who
 *                  modifies CBC ciphertext may not be detected.
 *                  GCM produces an "auth tag" that verifies integrity.
 *
 * WHAT THIS IS USED FOR:
 *   Storing LinkedIn access tokens and other secrets to disk in an
 *   encrypted form. Even if an attacker reads the file, they can't
 *   recover the plaintext without the ENCRYPTION_KEY.
 *
 * HOW ENCRYPTION WORKS (Step by Step):
 *
 *   Encrypt:
 *   Step 1 → Generate a random 16-byte IV (Initialization Vector)
 *            IV ensures the same plaintext produces different ciphertext
 *            each time — critical for security. NEVER reuse an IV.
 *   Step 2 → Create an AES-256-GCM cipher using KEY + IV
 *   Step 3 → Feed plaintext through cipher → get ciphertext bytes
 *   Step 4 → Extract the 16-byte GCM auth tag (proves integrity)
 *   Step 5 → Concatenate [IV | TAG | CIPHERTEXT] and encode as base64
 *
 *   Decrypt:
 *   Step 1 → Decode base64 → raw bytes
 *   Step 2 → Split bytes into IV (first 16), TAG (next 16), CIPHERTEXT (rest)
 *   Step 3 → Create decipher with KEY + IV
 *   Step 4 → Set the auth tag — decipher will verify it on .final()
 *   Step 5 → Decrypt → return plaintext string
 *
 * USAGE:
 *   import { encrypt, decrypt } from '../utils/encryption.js';
 *   const stored = encrypt('my-linkedin-token');  // safe to write to disk
 *   const token  = decrypt(stored);               // recovers original value
 * ============================================================
 */

import crypto from 'crypto';  // Node.js built-in cryptography module
import env from '../config/validateEnv.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const ALGORITHM  = 'aes-256-gcm'; // The encryption algorithm to use

const IV_LENGTH  = 16;  // AES block size in bytes (128 bits)
                         // GCM standard IV size is 12 bytes, but 16 also works.
                         // Must be consistent between encrypt/decrypt.

const TAG_LENGTH = 16;  // GCM authentication tag size in bytes (128 bits)
                         // This is the maximum (and most secure) tag length.

// Binary layout of the encrypted buffer:
//   [ IV: 16 bytes ] [ AUTH TAG: 16 bytes ] [ CIPHERTEXT: variable ]
//   |<--- offset 0 -->|<--- offset 16 --->|<--- offset 32 onwards --->|

/**
 * Encrypts a plaintext string using AES-256-GCM.
 *
 * Each call generates a fresh random IV, so encrypting the same string
 * twice produces completely different ciphertext — this is essential for
 * security (prevents pattern analysis attacks).
 *
 * @param {string} plaintext - The secret string to encrypt (e.g. an API token)
 * @returns {string} Base64-encoded string: [IV][AuthTag][Ciphertext]
 *
 * @example
 *   const encrypted = encrypt('ey...my-linkedin-token...');
 *   // Returns something like: "abc123xyz...base64string..."
 *   // Safe to write to a file or database
 */
export function encrypt(plaintext) {
  // ── Step 1: Derive the encryption key from our env variable ───────────────
  //
  // The ENCRYPTION_KEY env var is a 32-character UTF-8 string.
  // Buffer.from(..., 'utf8') converts it to 32 raw bytes.
  // AES-256 requires exactly 32 bytes (256 bits) as the key.
  const key = Buffer.from(env.ENCRYPTION_KEY, 'utf8');

  // ── Step 2: Generate a unique random IV for this encryption ───────────────
  //
  // The IV (Initialization Vector) is a random value that makes each
  // encryption unique. Even with the same key and plaintext, a different
  // IV produces completely different ciphertext.
  //
  // CRITICAL: Never reuse an IV with the same key. That's why we generate
  // a fresh random one each time with crypto.randomBytes().
  const iv = crypto.randomBytes(IV_LENGTH);

  // ── Step 3: Create the cipher and encrypt the plaintext ───────────────────
  //
  // createCipheriv(algorithm, key, iv) initializes a cipher object.
  // cipher.update(plaintext, inputEncoding) → returns encrypted bytes
  // cipher.final() → flushes remaining buffered data
  // Buffer.concat() joins both byte arrays into one continuous buffer
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'), // Encrypt the plaintext string
    cipher.final(),                   // Flush the final block
  ]);

  // ── Step 4: Extract the GCM authentication tag ────────────────────────────
  //
  // The auth tag is a cryptographic MAC (Message Authentication Code).
  // It proves that:
  //   (a) the ciphertext hasn't been modified since encryption
  //   (b) the decryptor has the correct key
  //
  // IMPORTANT: getAuthTag() must be called AFTER cipher.final()
  const tag = cipher.getAuthTag();

  // ── Step 5: Pack everything into one base64 string ────────────────────────
  //
  // We concatenate all three parts so decryption has everything it needs
  // from a single stored value:
  //   Buffer.concat([iv, tag, encrypted]) → one continuous byte array
  //   .toString('base64')                  → encode as a safe ASCII string
  //
  // The receiver knows where each part is because the lengths are fixed:
  //   iv  → always bytes 0–15
  //   tag → always bytes 16–31
  //   enc → bytes 32 onwards
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

/**
 * Decrypts a base64-encoded ciphertext produced by `encrypt()`.
 *
 * Verifies the GCM authentication tag before returning plaintext.
 * If the ciphertext has been tampered with, this throws an error
 * rather than returning corrupted data.
 *
 * @param {string} ciphertext - Base64 string produced by encrypt()
 * @returns {string} The original plaintext string
 * @throws {Error} If the ciphertext is invalid or has been tampered with
 *
 * @example
 *   const token = decrypt(storedEncryptedValue);
 *   // Returns the original token string
 */
export function decrypt(ciphertext) {
  // ── Step 1: Derive the same key used during encryption ────────────────────
  const key = Buffer.from(env.ENCRYPTION_KEY, 'utf8');

  // ── Step 2: Decode the base64 string back to raw bytes ────────────────────
  const buf = Buffer.from(ciphertext, 'base64');

  // ── Step 3: Unpack the three parts using their known offsets ──────────────
  //
  // buf.subarray(start, end) slices the buffer without copying memory.
  // We use the same fixed offsets that encrypt() used to pack the data.
  const iv        = buf.subarray(0, IV_LENGTH);                        // bytes 0–15
  const tag       = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);   // bytes 16–31
  const encrypted = buf.subarray(IV_LENGTH + TAG_LENGTH);              // bytes 32+

  // ── Step 4: Create the decipher and set the authentication tag ────────────
  //
  // createDecipheriv mirrors createCipheriv — needs same algorithm, key, IV.
  // setAuthTag() tells the decipher which tag to verify against.
  // Verification happens when .final() is called below.
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  // ── Step 5: Decrypt the ciphertext ────────────────────────────────────────
  //
  // decipher.update(data) → decrypts buffered data, returns partial plaintext
  // decipher.final('utf8') → verifies the auth tag and flushes remaining data
  //
  // If the auth tag check fails (tampered data, wrong key, or corrupted
  // ciphertext), .final() throws: "Unsupported state or unable to authenticate data"
  // This is the desired behavior — better to throw than return garbage.
  return decipher.update(encrypted) + decipher.final('utf8');
}
