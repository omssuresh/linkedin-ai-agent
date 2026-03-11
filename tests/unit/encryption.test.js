// tests/unit/encryption.test.js
import { encrypt, decrypt } from '../../src/utils/encryption.js';

// Set required env for tests
process.env.ENCRYPTION_KEY = 'test-encryption-key-32-chars!!!';

describe('Encryption Utility', () => {
  test('encrypts and decrypts plaintext correctly', () => {
    const original = 'my-secret-linkedin-token';
    const encrypted = encrypt(original);
    const decrypted = decrypt(encrypted);
    expect(decrypted).toBe(original);
  });

  test('produces different ciphertext for same input (random IV)', () => {
    const text = 'same-input';
    expect(encrypt(text)).not.toBe(encrypt(text));
  });

  test('throws on tampered ciphertext', () => {
    const encrypted = encrypt('hello');
    const tampered = encrypted.slice(0, -4) + 'XXXX';
    expect(() => decrypt(tampered)).toThrow();
  });
});