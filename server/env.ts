import { existsSync } from 'node:fs';
import path from 'node:path';

// Loads ./.env (project root) if present. Variables already set in the environment win, so values entered in
// cPanel's "Setup Node.js App" screen override the file.
export function loadEnvFile(): void {
  const file = path.resolve(process.cwd(), '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}
