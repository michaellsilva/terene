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
  // The counters of a sweep city by city, [{ code, contract_count, listed_count, target_count,
  // checked_count, failed_count, unknown_signers }], so an account that sees some cities gets only
  // theirs. Null in the sweeps before this, and until the sweep plans its requests.
  pgm.addColumn("signature_sweeps", {
    cities: { type: "jsonb" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumn("signature_sweeps", "cities");
};
