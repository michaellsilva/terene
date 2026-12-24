/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.addColumns("bot_attendances", {
    // Picked by the bot itself at one of its times (BOT_ATTENDANCE_CRON), and not handed by a person
    scheduled: { type: "boolean", notNull: true, default: false },
    // Out of the bot's hands: the contract waited, once at least, for the broker or for the signatures,
    // which may take a day, so the bot may take another one meanwhile
    parked: { type: "boolean", notNull: true, default: false },
    // When the bot last looked at the contract while it waited: a notice after it is news
    looked_at: { type: "timestamptz" },
  });

  // One contract in the bot's hands at a time, and never two attendances of the same contract
  pgm.dropIndex("bot_attendances", "status", {
    name: "bot_attendances_one_open",
  });
  pgm.sql(
    "CREATE UNIQUE INDEX bot_attendances_one_in_hand ON bot_attendances (status) WHERE status = 'open' AND NOT parked;",
  );
  pgm.sql(
    "CREATE UNIQUE INDEX bot_attendances_one_per_contract ON bot_attendances (contract_id) WHERE status = 'open';",
  );
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropIndex("bot_attendances", "contract_id", {
    name: "bot_attendances_one_per_contract",
  });
  pgm.dropIndex("bot_attendances", "status", {
    name: "bot_attendances_one_in_hand",
  });
  pgm.sql(
    "CREATE UNIQUE INDEX bot_attendances_one_open ON bot_attendances (status) WHERE status = 'open';",
  );
  pgm.dropColumns("bot_attendances", ["scheduled", "parked", "looked_at"]);
};
