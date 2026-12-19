/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// The daily limits of the costly requests to the source system (models/source-limit.js): how many of
// each kind the worker sent on each day, in Brasília's time, with the limit it had. And the requests a
// signature sweep left for another day when it reached its share of the limit (waiting_count), as the
// audit runs already keep the contracts they leave for the next run.

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  pgm.createTable("source_usage", {
    day: { type: "date", notNull: true, primaryKey: true },
    kind: { type: "text", notNull: true, primaryKey: true },
    count: { type: "integer", notNull: true, default: 0 },
    daily_limit: { type: "integer", notNull: true },
  });

  pgm.addColumn("signature_sweeps", {
    waiting_count: { type: "integer", notNull: true, default: 0 },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumn("signature_sweeps", "waiting_count");
  pgm.dropTable("source_usage");
};
