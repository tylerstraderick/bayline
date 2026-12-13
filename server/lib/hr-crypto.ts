import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../config';
import { HttpError } from './http';

// Field encryption for sensitive HR data (National Insurance numbers). Byte-compatible with the PHP app's
// hr_encrypt()/hr_decrypt() in includes/hr.php: AES-256-GCM, a 12-byte IV and 16-byte tag, stored as
// base64(iv ‖ tag ‖ ciphertext), with the key given as base64 of 32 bytes. Values written by either app decrypt
// in the other as long as HR_ENCRYPTION_KEY matches the PHP config['hr_encryption_key'].

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key, or null when HR_ENCRYPTION_KEY is missing or not base64 of exactly 32 bytes. */
function hrKey(): Buffer | null {
  const raw = config().HR_ENCRYPTION_KEY.trim();
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

export function hrEncryptionConfigured(): boolean {
  return hrKey() !== null;
}

export function hrEncrypt(value: string): string {
  const key = hrKey();
  if (!key) throw new HttpError(503, 'HR encryption is not set up. Ask your administrator to set HR_ENCRYPTION_KEY.');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const encrypted = Buffer.concat([cipher.update(value.trim(), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** The plaintext, or null when there is nothing stored, no usable key, or the value doesn't decrypt. */
export function hrDecrypt(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const key = hrKey();
  if (!key) return null;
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
