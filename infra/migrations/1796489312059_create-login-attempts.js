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
  // One row per "Entrar com Google" click, deleted when Google sends the user back
  pgm.createTable("login_attempts", {
    state: {
      type: "varchar(64)",
      primaryKey: true,
    },
    // PKCE secret, sent only in the token exchange
    code_verifier: {
      type: "varchar(128)",
      notNull: true,
    },
    nonce: {
      type: "varchar(64)",
      notNull: true,
    },
    expires_at: {
      type: "timestamptz",
      notNull: true,
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("login_attempts");
};
