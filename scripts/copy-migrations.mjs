// tsc only emits .js: copy the SQL migrations next to the compiled migrator.
import { cpSync } from 'node:fs';

cpSync('server/db/migrations', 'dist/server/db/migrations', { recursive: true });
