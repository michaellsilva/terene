/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

const STATUSES = [
  "awaiting",
  "in_review",
  "pending",
  "corrected",
  "approved_with_pending",
  "approved",
  "reviewed_awaiting_broker",
  "approved_by_broker",
  "cancelled",
  "unknown",
];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // The latest state of each contract seen in a reading
  pgm.createTable("contracts", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    // The contract's code in the external system
    source_code: { type: "bigint", notNull: true, unique: true },
    city_code: { type: "varchar(20)", notNull: true },
    development: { type: "varchar(255)", notNull: true },
    identifier: { type: "varchar(100)", notNull: true },
    client_name: { type: "varchar(255)", notNull: true },
    seller: { type: "varchar(255)", notNull: true },
    broker: { type: "varchar(255)" },
    reviewer: { type: "varchar(255)" },
    // When it was last sent for review: a contract sent again moves to the new day
    sent_at: { type: "timestamptz", notNull: true },
    status: {
      type: "varchar(40)",
      notNull: true,
      check: `status IN (${STATUSES.map((status) => `'${status}'`).join(", ")})`,
    },
    // The status code as the external system sent it, to explain an unknown status
    source_status: { type: "integer" },
    first_seen_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    last_seen_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    last_reading_id: { type: "uuid", notNull: true, references: "readings" },
  });

  pgm.createIndex("contracts", "last_reading_id");
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contracts");
};
