/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// Accounts activated before "forgot my password" existed get its features, like the ones activated
// from now on (models/authorization.js): someone logged in may also open a link from that email.
const FEATURES = ["create:password_reset", "update:password_reset"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  pgm.sql(`
    UPDATE users
    SET features = ARRAY(
      SELECT DISTINCT unnest(features || ARRAY['${FEATURES.join("', '")}']::varchar[])
      ORDER BY 1
    ),
    updated_at = now()
    WHERE 'create:session' = ANY(features);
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
};
