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
  // One row per counted attempt (a failed login, a sign-up), under the SHA-256 of what it counts by
  // ("login:email:…", "signup:address:…"), so no email or IP address is kept. Rows older than a day
  // are deleted as new attempts come.
  pgm.createTable("rate_limit_hits", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    key_hash: {
      type: "varchar(64)",
      notNull: true,
    },
    hit_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
  pgm.createIndex("rate_limit_hits", ["key_hash", "hit_at"]);
  pgm.createIndex("rate_limit_hits", "hit_at");
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("rate_limit_hits");
};
