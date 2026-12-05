/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // One reading of the contract list in the external system, asked from the app and done by the worker
  pgm.createTable("readings", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    // queued, then running, then done, mismatched (the passes never matched) or failed
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: "status IN ('queued', 'running', 'done', 'mismatched', 'failed')",
    },
    city_code: { type: "varchar(20)" },
    passes: { type: "integer", notNull: true, default: 0 },
    contract_count: { type: "integer" },
    // Contracts per development and status as this reading saw them, kept as history
    totals: { type: "jsonb" },
    // Status codes the profile does not know: each one is an alert
    unknown_statuses: { type: "jsonb" },
    // Name, message and action of the error, never a raw answer from the external system
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });

  pgm.createIndex("readings", "created_at");
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("readings");
};
