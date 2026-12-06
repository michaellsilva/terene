import { resolve } from "node:path";
import { runner } from "node-pg-migrate";
import database from "#infra/database.js";

const defaultMigrationOptions = {
  dir: resolve("infra", "migrations"),
  direction: "up",
  migrationsTable: "pgmigrations",
  log: () => {},
};

async function listPendingMigrations() {
  return runMigrations({ dryRun: true });
}

async function runPendingMigrations() {
  return runMigrations({ dryRun: false });
}

async function runMigrations({ dryRun }) {
  // node-pg-migrate holds a session lock while it runs, which a transaction pooler would lose
  const dbClient = await database.getNewClient({ direct: true });

  try {
    const migrations = await runner({
      ...defaultMigrationOptions,
      dbClient,
      dryRun,
    });

    // The absolute file path stays on the server
    return migrations.map(({ name, timestamp }) => ({ name, timestamp }));
  } finally {
    await dbClient.end();
  }
}

const migrator = {
  listPendingMigrations,
  runPendingMigrations,
};

export default migrator;
