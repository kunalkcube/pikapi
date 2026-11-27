import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  EncryptionConfigError,
  EncryptionDecryptionError,
  decryptSecret,
  encryptSecret,
  timingSafeStringEqual,
  validateMasterKey,
} from '../src/index.js';

describe('AES-256-GCM Envelope Encryption', () => {
  const hexKey = randomBytes(32).toString('hex');
  const base64Key = randomBytes(32).toString('base64');

  it('validates 64-char hex and 32-byte base64 keys', () => {
    expect(validateMasterKey(hexKey).length).toBe(32);
    expect(validateMasterKey(base64Key).length).toBe(32);
    expect(validateMasterKey(randomBytes(32)).length).toBe(32);
  });

  it('fails closed when MASTER_ENCRYPTION_KEY is missing or malformed', () => {
    expect(() => validateMasterKey(undefined)).toThrowError(EncryptionConfigError);
    expect(() => validateMasterKey('')).toThrowError(EncryptionConfigError);
    expect(() => validateMasterKey('   ')).toThrowError(EncryptionConfigError);
    expect(() => validateMasterKey('abcd')).toThrowError(EncryptionConfigError);
    expect(() => validateMasterKey('z'.repeat(64))).toThrowError(EncryptionConfigError);
    expect(() => validateMasterKey(Buffer.alloc(16, 1))).toThrowError(EncryptionConfigError);
    expect(() => encryptSecret('secret-token', undefined)).toThrowError(EncryptionConfigError);
    expect(() => decryptSecret('v1:aa:bb:cc', 'too-short')).toThrowError(EncryptionConfigError);
  });

  it('encrypts and decrypts round-trip with hex and base64 keys', () => {
    const plaintext = 'ya29.a0AfH6SMBx-super-secret-oauth-token';
    const encryptedHex = encryptSecret(plaintext, hexKey);
    expect(encryptedHex.split(':')).toHaveLength(4);
    expect(encryptedHex.startsWith('v1:')).toBe(true);
    expect(decryptSecret(encryptedHex, hexKey)).toBe(plaintext);

    const encryptedB64 = encryptSecret(plaintext, base64Key);
    expect(decryptSecret(encryptedB64, base64Key)).toBe(plaintext);
  });

  it('handles empty plaintext round-trip', () => {
    const encrypted = encryptSecret('', hexKey);
    expect(decryptSecret(encrypted, hexKey)).toBe('');
  });

  it('produces unique ciphertexts for identical plaintexts (random 12-byte IV)', () => {
    const first = encryptSecret('identical-token', hexKey);
    const second = encryptSecret('identical-token', hexKey);
    expect(first).not.toBe(second);
    expect(decryptSecret(first, hexKey)).toBe('identical-token');
    expect(decryptSecret(second, hexKey)).toBe('identical-token');
  });

  it('fails closed on tampered ciphertext, tag, IV, wrong key, non-base64url chars, or malformed envelope', () => {
    const encrypted = encryptSecret('refresh-token-value', hexKey);
    const [version, iv, tag, cipher] = encrypted.split(':') as [string, string, string, string];

    const tamperedCipher = `${version}:${iv}:${tag}:${Buffer.from('tampered').toString('base64url')}`;
    expect(() => decryptSecret(tamperedCipher, hexKey)).toThrowError(EncryptionDecryptionError);

    const badTagBuf = Buffer.from(tag, 'base64url');
    badTagBuf[0] = (badTagBuf[0] ?? 0) ^ 0xff;
    const tamperedTag = `${version}:${iv}:${badTagBuf.toString('base64url')}:${cipher}`;
    expect(() => decryptSecret(tamperedTag, hexKey)).toThrowError(EncryptionDecryptionError);

    const badIvBuf = Buffer.from(iv, 'base64url');
    badIvBuf[0] = (badIvBuf[0] ?? 0) ^ 0xff;
    const tamperedIv = `${version}:${badIvBuf.toString('base64url')}:${tag}:${cipher}`;
    expect(() => decryptSecret(tamperedIv, hexKey)).toThrowError(EncryptionDecryptionError);

    // Reject envelopes containing non-base64url whitespace or symbols
    expect(() => decryptSecret(`${version}:${iv} :${tag}:${cipher}`, hexKey)).toThrowError(
      EncryptionDecryptionError,
    );
    expect(() => decryptSecret(`${version}:${iv}:${tag}!:${cipher}`, hexKey)).toThrowError(
      EncryptionDecryptionError,
    );

    const wrongKey = randomBytes(32).toString('hex');
    expect(() => decryptSecret(encrypted, wrongKey)).toThrowError(EncryptionDecryptionError);

    expect(() => decryptSecret('v2:abc:def:ghi', hexKey)).toThrowError(EncryptionDecryptionError);
    expect(() => decryptSecret('not-an-envelope', hexKey)).toThrowError(EncryptionDecryptionError);
    expect(() => decryptSecret('', hexKey)).toThrowError(EncryptionDecryptionError);
  });

  it('compares strings in constant time via timingSafeStringEqual', () => {
    expect(timingSafeStringEqual('secret-token', 'secret-token')).toBe(true);
    expect(timingSafeStringEqual('', '')).toBe(true);
    expect(timingSafeStringEqual('secret-token', 'secret-tokeN')).toBe(false);
    expect(timingSafeStringEqual('short', 'much-longer-string')).toBe(false);
  });
});
