import bcrypt from 'bcryptjs';

const COST = 12;

// Hashes imported from the PHP app use PHP's "$2y$" bcrypt prefix. It is the same algorithm as "$2b$",
// so normalise the prefix before verifying.
function normalise(hash: string): string {
  return hash.startsWith('$2y$') ? `$2b$${hash.slice(4)}` : hash;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!hash) return false;
  try {
    return await bcrypt.compare(password, normalise(hash));
  } catch {
    return false;
  }
}

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, COST);
}

let dummyHash: Promise<string> | undefined;

/** Run a real comparison when the email does not exist, so response timing doesn't reveal valid accounts. */
export async function verifyAgainstDummy(password: string): Promise<false> {
  dummyHash ??= hashPassword('bayline-timing-equaliser');
  await bcrypt.compare(password, await dummyHash);
  return false;
}
