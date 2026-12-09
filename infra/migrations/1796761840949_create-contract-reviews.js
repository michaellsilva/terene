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
  // What the review bot said of each contract still on its way, every time its opinion changed
  // (models/review.js): the history that lets the app set the bot next to what the reviewers did
  // afterwards. Nothing personal is kept: the reasons are a finding of the audit, the subject of a
  // request, where the signatures stand.
  pgm.createTable("contract_reviews", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    contract_id: {
      type: "uuid",
      notNull: true,
      references: "contracts",
      onDelete: "CASCADE",
    },
    verdict: { type: "varchar(20)", notNull: true },
    reasons: { type: "jsonb", notNull: true },
    // The contract's status when the opinion was given
    contract_status: { type: "varchar(40)", notNull: true },
    // The version of the rules that gave the opinion
    rules: { type: "varchar(40)", notNull: true },
    // When the bot first gave this opinion of the contract, and the last time it gave the same one
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    seen_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
  pgm.createIndex("contract_reviews", ["contract_id", "created_at"]);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_reviews");
};
