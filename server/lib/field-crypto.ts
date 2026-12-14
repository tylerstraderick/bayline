import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// AES-256-GCM field encryption: a 12-byte IV and 16-byte tag, stored as base64(iv ‖ tag ‖ ciphertext), with the key
// given as base64 of 32 bytes. Used for HR NI numbers (lib/hr-crypto.ts, byte-compatible with the PHP app) and
// supplier trade account details (lib/supplier-connections.ts), each with its own key.

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key, or null when it is missing or not base64 of exactly 32 bytes. */
export function parseFieldKey(raw: string): Buffer | null {
  const value = raw.trim();
  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const key = Buffer.from(value, 'base64');
  return key.length === 32 ? key : null;
}

export function encryptField(key: Buffer, value: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** The plaintext, or null when nothing is stored or the value doesn't decrypt with this key. */
export function decryptField(key: Buffer, stored: string | null | undefined): string | null {
  if (!stored) return null;
  const raw = Buffer.from(stored, 'base64');
  if (raw.length < IV_BYTES + TAG_BYTES + 1) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    return null; // wrong key or tampered value
  }
}
