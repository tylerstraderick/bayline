import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';

// Private file storage on local disk under STORAGE_DIR (default ./storage in the app root, which on cPanel sits
// outside public_html). Files are stored under random 64-hex names; the database keeps the original name and
// MIME type. Files are only ever served through authenticated routes that re-check company_id.

export type StorageArea = 'job-photos' | 'hr-documents' | 'supplier-invoices';

const STORED_NAME = /^[a-f0-9]{64}$/;

function areaDir(area: StorageArea): string {
  return path.join(config().STORAGE_DIR, area);
}

export async function saveFile(area: StorageArea, data: Buffer): Promise<string> {
  const storedName = randomBytes(32).toString('hex');
  await mkdir(areaDir(area), { recursive: true, mode: 0o700 });
  await writeFile(path.join(areaDir(area), storedName), data, { mode: 0o600, flag: 'wx' });
  return storedName;
}

export async function deleteFile(area: StorageArea, storedName: string): Promise<void> {
  if (!STORED_NAME.test(storedName)) return;
  await unlink(path.join(areaDir(area), storedName)).catch(() => {});
}

/** Null when the name is malformed or the file is missing. */
export function openFile(area: StorageArea, storedName: string) {
  if (!STORED_NAME.test(storedName)) return null;
  const file = path.join(areaDir(area), storedName);
  return existsSync(file) ? createReadStream(file) : null;
}

/** The whole file, for sending on (null when the name is malformed or the file is missing). */
export async function readStoredFile(area: StorageArea, storedName: string): Promise<Buffer | null> {
  if (!STORED_NAME.test(storedName)) return null;
  return readFile(path.join(areaDir(area), storedName)).catch(() => null);
}

/** Detect the real image type from magic bytes; never trust the browser-supplied MIME type. */
export function sniffImageType(data: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** HR documents: PDF, JPG or PNG, detected from the content (PHP checked with finfo). */
export function sniffDocumentType(data: Buffer): 'application/pdf' | 'image/jpeg' | 'image/png' | null {
  if (data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  const image = sniffImageType(data);
  return image === 'image/jpeg' || image === 'image/png' ? image : null;
}

/** Supplier invoices: PDF or a photo (JPG, PNG, WebP), detected from the content. */
export function sniffInvoiceType(data: Buffer): 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return sniffImageType(data);
}
