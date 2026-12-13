import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';

// Plain-SQL migrations: server/db/migrations/NNN_name.sql, applied in filename order, each in its own
// transaction, tracked in schema_migrations. Never edit a migration that has been applied anywhere —
// add a new numbered file instead. The build copies this folder to dist/server/db/migrations.
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

export async function migrate(pool: pg.Pool, log: (message: string) => void = console.log): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query(
      'create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())',
    );
    // Serialise concurrent migrators (e.g. two app processes starting at once).
    await client.query('select pg_advisory_lock(727001)');
    const done = new Set(
      (await client.query<{ name: string }>('select name from schema_migrations')).rows.map((row) => row.name),
    );
    const files = (await readdir(MIGRATIONS_DIR)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      log(`Applying ${file}`);
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into schema_migrations(name) values ($1)', [file]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback');
        throw new Error(`Migration ${file} failed: ${(error as Error).message}`);
      }
      applied.push(file);
    }
    await client.query('select pg_advisory_unlock(727001)');
  } finally {
    client.release();
  }
  return applied;
}
