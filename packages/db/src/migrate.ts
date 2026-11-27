import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb } from './client.js';

async function main(): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    console.error('[pikapi/db] DATABASE_URL environment variable is required to run migrations.');
    process.exit(1);
  }

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationsFolder = path.resolve(currentDir, '../migrations');

  const { db, close } = createDb(databaseUrl, { max: 2 });
  try {
    console.info(`[pikapi/db] Applying migrations from ${migrationsFolder}`);
    await migrate(db, { migrationsFolder });
    console.info('[pikapi/db] Database migrations applied cleanly.');
  } finally {
    await close();
  }
}

main().catch((err: unknown) => {
  console.error('[pikapi/db] Migration failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
