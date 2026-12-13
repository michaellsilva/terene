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
  // The launch round (models/launch-round.js) reads only the cities of a launch: their list, their
  // chats and their signatures. Null is every city of SOURCE_CITIES, as before.
  pgm.addColumns("readings", {
    only_cities: { type: "text[]" },
  });
  pgm.addColumns("signature_sweeps", {
    only_cities: { type: "text[]" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumns("signature_sweeps", ["only_cities"]);
  pgm.dropColumns("readings", ["only_cities"]);
};
