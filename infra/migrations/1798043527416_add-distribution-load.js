// Who may say on the screen that an attendant is not reviewing
const FEATURES = ["update:attendant"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("contracts", {
    // The attendant's code in the source system, which tells apart two accounts with the same name.
    // Null when the profile does not read it, and in the contracts saved before it did.
    reviewer_code: { type: "bigint" },
    // Of a contract that came back to the queue: who had it in review just before. Only while it awaits
    // review again.
    returned_from: { type: "text" },
    returned_from_code: { type: "bigint" },
  });

  // The people an administrator marked as not reviewing, by their code in the source system: no
  // distribution gives them a contract until they are marked back (models/attendants.js). It is not a
  // column of source_attendants because the worker replaces that list each time it reads it.
  pgm.createTable("attendants_not_reviewing", {
    code: { type: "bigint", primaryKey: true },
    name: { type: "text", notNull: true },
    marked_by: { type: "uuid", references: "users", onDelete: "SET NULL" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // A distribution may take in several cities
  pgm.addColumns("contract_distributions", { city_codes: { type: "text[]" } });
  pgm.sql("UPDATE contract_distributions SET city_codes = ARRAY[city_code];");
  pgm.alterColumn("contract_distributions", "city_codes", { notNull: true });
  pgm.dropIndex("contract_distributions", ["city_code", "created_at"]);
  pgm.dropColumns("contract_distributions", ["city_code"]);
  pgm.createIndex("contract_distributions", "created_at");

  // A refresh of the queue asked for by a distribution also reads who may receive the contracts and what
  // each one has in review in every city (models/review-queue.js)
  pgm.addColumns("review_queue_refreshes", {
    for_distribution: { type: "boolean", notNull: true, default: false },
  });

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
  pgm.dropColumns("review_queue_refreshes", ["for_distribution"]);

  // One city each again: a distribution of several stays with its first
  pgm.dropIndex("contract_distributions", "created_at");
  pgm.addColumns("contract_distributions", {
    city_code: { type: "varchar(20)" },
  });
  pgm.sql("UPDATE contract_distributions SET city_code = city_codes[1];");
  pgm.alterColumn("contract_distributions", "city_code", { notNull: true });
  pgm.dropColumns("contract_distributions", ["city_codes"]);
  pgm.createIndex("contract_distributions", ["city_code", "created_at"]);

  pgm.dropTable("attendants_not_reviewing");
  pgm.dropColumns("contracts", [
    "reviewer_code",
    "returned_from",
    "returned_from_code",
  ]);
};
