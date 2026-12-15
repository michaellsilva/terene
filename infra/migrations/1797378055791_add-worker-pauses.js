/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// The panic button of the status page: while a pause is open (resumed_at null), the worker sends
// nothing to the source system. One row per time it was stopped, with who stopped it and who turned it
// back on. The administrators get the feature of the button.
const FEATURES = ["update:worker"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  pgm.createTable("worker_pauses", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    paused_by: { type: "uuid", references: "users", onDelete: "SET NULL" },
    paused_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    resumed_by: { type: "uuid", references: "users", onDelete: "SET NULL" },
    resumed_at: { type: "timestamptz" },
  });

  // At most one pause open at a time
  pgm.sql(
    "CREATE UNIQUE INDEX worker_pauses_one_open ON worker_pauses ((true)) WHERE resumed_at IS NULL;",
  );

  pgm.sql(`
    UPDATE users
    SET features = ARRAY(
      SELECT DISTINCT unnest(features || ARRAY['${FEATURES.join("', '")}']::varchar[])
      ORDER BY 1
    ),
    updated_at = now()
    WHERE 'update:user:others' = ANY(features);
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.sql(`
    UPDATE users
    SET features = ARRAY(
      SELECT unnest(features)
      EXCEPT SELECT unnest(ARRAY['${FEATURES.join("', '")}']::varchar[])
      ORDER BY 1
    ),
    updated_at = now()
    WHERE features && ARRAY['${FEATURES.join("', '")}']::varchar[];
  `);
  pgm.dropTable("worker_pauses");
};
