import { config } from '../config';
import { decryptField, encryptField, parseFieldKey } from './field-crypto';
import { HttpError } from './http';

// Field encryption for sensitive HR data (National Insurance numbers). Byte-compatible with the PHP app's
// hr_encrypt()/hr_decrypt() in includes/hr.php: AES-256-GCM, a 12-byte IV and 16-byte tag, stored as
// base64(iv ‖ tag ‖ ciphertext), with the key given as base64 of 32 bytes. Values written by either app decrypt
// in the other as long as HR_ENCRYPTION_KEY matches the PHP config['hr_encryption_key']. The format is in field-crypto.ts.

/** The key, or null when HR_ENCRYPTION_KEY is missing or not base64 of exactly 32 bytes. */
const hrKey = () => parseFieldKey(config().HR_ENCRYPTION_KEY);

export function hrEncryptionConfigured(): boolean {
  return hrKey() !== null;
}

export function hrEncrypt(value: string): string {
  const key = hrKey();
  if (!key) throw new HttpError(503, 'HR encryption is not set up. Ask your administrator to set HR_ENCRYPTION_KEY.');
  return encryptField(key, value.trim());
}

/** The plaintext, or null when there is nothing stored, no usable key, or the value doesn't decrypt. */
export function hrDecrypt(stored: string | null | undefined): string | null {
  const key = hrKey();
  return key ? decryptField(key, stored) : null;
}
