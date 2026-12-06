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
  // One comparison of the review spreadsheet with the latest reading, asked from the app and done by the
  // worker. A simulation only reads the spreadsheet; a write also appends the new rows at its end.
  pgm.createTable("sheet_syncs", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    mode: {
      type: "varchar(20)",
      notNull: true,
      check: "mode IN ('simulation', 'write')",
    },
    // queued, then running, then done or failed
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: "status IN ('queued', 'running', 'done', 'failed')",
    },
    // A write appends only what the simulation it names showed, and fails if the table or the
    // reading changed since then
    simulation_id: {
      type: "uuid",
      references: "sheet_syncs",
      onDelete: "SET NULL",
    },
    // The reading the comparison used: the latest one that finished well when the worker ran it
    reading_id: { type: "uuid", references: "readings", onDelete: "SET NULL" },
    reading_finished_at: { type: "timestamptz" },
    // Data rows in the spreadsheet's table when the worker read it
    sheet_row_count: { type: "integer" },
    // Contracts of the development that the reading saw with a status that enters the spreadsheet
    eligible_count: { type: "integer" },
    // Rows to append (a simulation) or appended (a write), in the order they go in
    new_rows: { type: "jsonb" },
    // Eligible contracts left out, each with the reason, for a person to look at
    skipped: { type: "jsonb" },
    // Spreadsheet rows that no longer match the reading, each with what differs
    divergences: { type: "jsonb" },
    // Empty rows in the middle of the table: the worker does not write while there are any
    blank_rows: { type: "jsonb" },
    written_count: { type: "integer" },
    // After a write, whether the table read back as expected
    verification: { type: "jsonb" },
    // Name, message and action of the error, never spreadsheet content
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });

  pgm.createIndex("sheet_syncs", "created_at");
  // Two writes at the same time would both append the same rows, even from two workers
  pgm.createIndex("sheet_syncs", "mode", {
    name: "sheet_syncs_one_running_write",
    unique: true,
    where: "mode = 'write' AND status = 'running'",
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("sheet_syncs");
};
