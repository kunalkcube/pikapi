import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { EncryptionConfigError, EncryptionDecryptionError } from './errors.js';

const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const ENVELOPE_VERSION = 'v1';
const BASE64URL_NON_EMPTY_RE = /^[A-Za-z0-9_-]+$/;
const BASE64URL_MAYBE_EMPTY_RE = /^[A-Za-z0-9_-]*$/;

/**
 * Constant-time string comparison that avoids leaking string length via timing
 * by hashing both inputs with SHA-256 before comparing fixed-length digests.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export function validateMasterKey(rawKey: string | Buffer | undefined | null): Buffer {
  if (rawKey === undefined || rawKey === null) {
    throw new EncryptionConfigError('MASTER_ENCRYPTION_KEY is missing');
  }

  if (Buffer.isBuffer(rawKey)) {
    if (rawKey.length !== KEY_BYTE_LENGTH) {
      throw new EncryptionConfigError(
        `MASTER_ENCRYPTION_KEY buffer must be ${KEY_BYTE_LENGTH} bytes, got ${rawKey.length}`,
      );
    }
    return rawKey;
  }

  if (typeof rawKey !== 'string') {
    throw new EncryptionConfigError('MASTER_ENCRYPTION_KEY must be a string or Buffer');
  }

  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw new EncryptionConfigError('MASTER_ENCRYPTION_KEY is empty');
  }

  // 64-character hex encoding
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }

  // 32-byte base64 (or base64url) encoding
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64');
    // Verify canonical round-trip length and non-corrupted padding
    const reEncoded = decoded.toString('base64').replace(/=+$/, '');
    const stripped = normalized.replace(/=+$/, '');
    if (decoded.length === KEY_BYTE_LENGTH && reEncoded === stripped) {
      return decoded;
    }
  }

  throw new EncryptionConfigError(
    'MASTER_ENCRYPTION_KEY must be a 64-character hex string or a 32-byte base64 string',
  );
}

export function encryptSecret(plaintext: string, masterKey: string | Buffer | undefined): string {
  const key = validateMasterKey(masterKey);
  if (typeof plaintext !== 'string') {
    throw new EncryptionDecryptionError('Plaintext must be a string');
  }

  const iv = randomBytes(IV_BYTE_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    iv.toString('base64url'),
    authTag.toString('base64url'),
    encrypted.toString('base64url'),
  ].join(':');
}

export function decryptSecret(payload: string, masterKey: string | Buffer | undefined): string {
  const key = validateMasterKey(masterKey);

  if (typeof payload !== 'string' || payload.length === 0) {
    throw new EncryptionDecryptionError('Encrypted payload must be a non-empty string');
  }

  const parts = payload.split(':');
  if (parts.length !== 4) {
    throw new EncryptionDecryptionError('Encrypted payload has invalid envelope format');
  }

  const [version, ivPart, tagPart, cipherPart] = parts;
  if (version !== ENVELOPE_VERSION) {
    throw new EncryptionDecryptionError(`Unsupported encryption envelope version: ${version}`);
  }

  if (!ivPart || !tagPart || cipherPart === undefined) {
    throw new EncryptionDecryptionError('Encrypted payload is missing required envelope components');
  }

  if (
    !BASE64URL_NON_EMPTY_RE.test(ivPart) ||
    !BASE64URL_NON_EMPTY_RE.test(tagPart) ||
    !BASE64URL_MAYBE_EMPTY_RE.test(cipherPart)
  ) {
    throw new EncryptionDecryptionError('Encrypted payload contains invalid base64url encoding');
  }

  const iv = Buffer.from(ivPart, 'base64url');
  const authTag = Buffer.from(tagPart, 'base64url');
  const ciphertext = Buffer.from(cipherPart, 'base64url');

  if (iv.length !== IV_BYTE_LENGTH) {
    throw new EncryptionDecryptionError('Encrypted payload contains an invalid IV length');
  }
  if (authTag.length !== AUTH_TAG_BYTE_LENGTH) {
    throw new EncryptionDecryptionError('Encrypted payload contains an invalid auth tag length');
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: AUTH_TAG_BYTE_LENGTH,
    });
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    throw new EncryptionDecryptionError('Failed to decrypt or authenticate payload', {
      cause: err,
    });
  }
}
