import "#infra/env.js";
import pg from "pg";

// Creates the database in DATABASE_URL when the Postgres container does not have it yet. The container
// only creates the development database, so `npm test` runs this to get a database of its own.
const target = new URL(process.env.DATABASE_URL);
const databaseName = decodeURIComponent(target.pathname.slice(1));

const maintenanceUrl = new URL(target);
maintenanceUrl.pathname = "/postgres";

const client = new pg.Client({ connectionString: maintenanceUrl.href });
await client.connect();

try {
  const existing = await client.query({
    text: "SELECT 1 FROM pg_database WHERE datname = $1;",
    values: [databaseName],
  });

  if (existing.rowCount === 0) {
    await client.query(
      `CREATE DATABASE ${client.escapeIdentifier(databaseName)};`,
    );
    console.log(`Created database ${databaseName}.`);
  }
} finally {
  await client.end();
}
