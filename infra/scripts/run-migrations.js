import "#infra/env.js";
import migrator from "#models/migrator.js";

const migratedMigrations = await migrator.runPendingMigrations();

if (migratedMigrations.length === 0) {
  console.log("No pending migrations.");
}

for (const migration of migratedMigrations) {
  console.log(`Migrated: ${migration.name}`);
}
