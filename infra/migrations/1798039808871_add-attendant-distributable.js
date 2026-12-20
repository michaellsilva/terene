/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // Whether a distribution may give contracts to this person. False for the ones the worker's settings
  // leave out of every distribution (SOURCE_DISTRIBUTION_EXCLUDED), who may still receive a contract
  // directed to them by name. The worker writes it each time it reads the city's list.
  pgm.addColumns("source_attendants", {
    distributable: { type: "boolean", notNull: true, default: true },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropColumns("source_attendants", ["distributable"]);
};
