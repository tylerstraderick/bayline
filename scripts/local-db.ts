// Local development PostgreSQL without Docker or a system install (uses the embedded-postgres binaries).
// Data persists in ./.pgdata. Leave this running in its own terminal; Ctrl+C stops it.
//   npm run db:local
// Connection string: postgres://postgres:postgres@localhost:54329/bayline  (matches .env.example)
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.LOCAL_DB_PORT ?? 54329);
const DATA_DIR = path.resolve('.pgdata');
const DATABASES = ['bayline', 'bayline_test'];

async function main() {
  const firstRun = !existsSync(path.join(DATA_DIR, 'PG_VERSION'));
  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    port: PORT,
    user: 'postgres',
    password: 'postgres',
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    onLog: () => {},
  });

  if (firstRun) await pg.initialise();
  await pg.start();

  const client = pg.getPgClient();
  await client.connect();
  for (const name of DATABASES) {
    const exists = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (!exists.rowCount) await pg.createDatabase(name);
  }
  await client.end();

  console.log(`Local PostgreSQL ready on port ${PORT} (databases: ${DATABASES.join(', ')}). Ctrl+C to stop.`);

  const stop = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
