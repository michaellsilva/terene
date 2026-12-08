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
  // A run asked from the page audits one group of contracts: the approved ones or the ones still on
  // their way (models/audit-rules.js). Null audits both, as the nightly run does.
  pgm.addColumns("audit_runs", {
    scope: { type: "varchar(20)" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumns("audit_runs", ["scope"]);
};
