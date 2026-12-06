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
  // A reading goes through every city of SOURCE_CITIES, one after the other: each one's code, the
  // developments it is limited to, its name once the list shows it, its passes and how it ended.
  // readings.city_code, of the readings of one city, stays for the older rows.
  pgm.addColumn("readings", {
    cities: { type: "jsonb" },
  });

  // The city's name as the source writes it, for the city filter of the pages
  pgm.addColumn("contracts", {
    city_name: { type: "text" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropColumn("contracts", "city_name");
  pgm.dropColumn("readings", "cities");
};
