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
  // A person who uses the app. What each one may do is in "features", granted on activation.
  pgm.createTable("users", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    username: {
      type: "varchar(30)",
      notNull: true,
    },
    // 254 is the longest address SMTP accepts
    email: {
      type: "varchar(254)",
      notNull: true,
    },
    // Only the scrypt hash, with its salt and cost: "scrypt$N$r$p$salt$hash"
    password: {
      type: "varchar(200)",
      notNull: true,
    },
    features: {
      type: "varchar[]",
      notNull: true,
      default: pgm.func("'{}'"),
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
  // "Ana" and "ana" are the same user, and so are two spellings of the same email
  pgm.sql(
    "CREATE UNIQUE INDEX users_username_unique ON users (lower(username));",
  );
  pgm.sql("CREATE UNIQUE INDEX users_email_unique ON users (lower(email));");
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("users");
};
