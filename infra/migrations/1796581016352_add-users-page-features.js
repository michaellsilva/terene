/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// Administrators list the accounts and change the cities and "Pode buscar" of each one, on the users
// page (models/authorization.js). The ones made before this get these features too.
const FEATURES = ["read:user:others", "update:user:permissions"];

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
};
