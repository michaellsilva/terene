/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// "Vê atendentes" (models/authorization.js): the attendant of each contract, in the list of contracts
// and in the reports. A new account starts without it; every account activated before this keeps
// seeing them, and an administrator takes it away on the users page from who should not.
const FEATURES = ["read:reviewer"];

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
    WHERE 'read:contract' = ANY(features);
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
