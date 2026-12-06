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
  // After saving the contracts, a reading reads the chat of the ones with a pendência
  pgm.addColumns("readings", {
    // How many chats the reading has to read: null when the profile has no chat query
    chat_total: { type: "integer" },
    chat_read: { type: "integer", notNull: true, default: 0 },
    chat_failed: { type: "integer", notNull: true, default: 0 },
    chat_finished_at: { type: "timestamptz" },
    // Why the reading stopped reading chats before the end, in the app's words
    chat_error: { type: "jsonb" },
  });

  // What is still open in each contract with a pendência, as its chat showed it the last time
  pgm.createTable("contract_pendencies", {
    contract_id: {
      type: "uuid",
      primaryKey: true,
      references: "contracts",
      onDelete: "CASCADE",
    },
    reading_id: { type: "uuid", references: "readings", onDelete: "SET NULL" },
    // What is missing or has to be fixed, without personal data; null until a chat is read
    items: { type: "jsonb" },
    // The automatic reviewer's latest state message: when it came and whether it said nothing is missing
    automatic: { type: "jsonb" },
    // Who wrote last in the chat and when, without the text
    last_message: { type: "jsonb" },
    read_at: { type: "timestamptz" },
    // Why the chat could not be read the last time, in the app's words; the items above are older
    error: { type: "text" },
    checked_at: { type: "timestamptz", notNull: true },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_pendencies");
  pgm.dropColumns("readings", [
    "chat_total",
    "chat_read",
    "chat_failed",
    "chat_finished_at",
    "chat_error",
  ]);
};
