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
  // The codes of the cities an account sees: empty, none, as a new account starts; null, every city,
  // the ones read now and the ones that come later
  pgm.addColumn("users", {
    cities: { type: "varchar(20)[]", default: pgm.func("'{}'") },
  });

  // The accounts activated before this keep seeing every city, and keep searching the source system:
  // its features (create:reading, create:contract_refresh, create:signature_sweep) stay as they are.
  // An account still waiting for its activation starts like a new one.
  pgm.sql(
    "UPDATE users SET cities = NULL WHERE NOT ('read:activation_token' = ANY(features));",
  );
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumn("users", "cities");
};
