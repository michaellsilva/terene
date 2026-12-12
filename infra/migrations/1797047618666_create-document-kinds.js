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
  // What a model with vision said of an attached file the local reading could not tell
  // (infra/vision.js), so the same file never leaves the machine twice. Nothing of the file is kept:
  // only the SHA-256 of its bytes, which tells it apart from another file and says nothing of what is
  // in it, and the kinds of document the model saw.
  pgm.createTable("document_kinds", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    file_hash: { type: "char(64)", notNull: true },
    // The model that looked: another model looks again
    model: { type: "varchar(80)", notNull: true },
    kinds: { type: "jsonb", notNull: true },
    // Whether the model could tell what every page is
    settled: { type: "boolean", notNull: true },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  pgm.addConstraint("document_kinds", "document_kinds_file_hash_model_key", {
    unique: ["file_hash", "model"],
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("document_kinds");
};
