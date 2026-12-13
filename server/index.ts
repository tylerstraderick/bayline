import { createApp } from './app';
import { config } from './config';
import { closeDb, pgPool } from './db';
import { migrate } from './db/migrate';

async function main() {
  const { PORT, BASE_PATH, NODE_ENV } = config();
  // Apply pending migrations on boot. On cPanel there is often no shell to run them separately.
  await migrate(pgPool());

  const server = createApp().listen(PORT, () => {
    console.log(`Bayline ${NODE_ENV} server listening on :${PORT}${BASE_PATH || '/'}`);
  });

  const shutdown = () => {
    server.close(() => {
      closeDb().finally(() => process.exit(0));
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
