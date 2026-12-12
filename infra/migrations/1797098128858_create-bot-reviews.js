/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

// Administrators send contracts to the review bot from its page and say whether they agree with its
// opinion (models/authorization.js). The ones made before this get these features too.
const FEATURES = ["create:bot_review", "create:review_feedback"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // The contracts someone sent to the review bot (models/bot-review.js): the worker reads each one
  // again, audits its registration and keeps the bot's opinion, one at a time
  pgm.createTable("bot_reviews", {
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
    // Who asked: the account may be gone later
    user_id: { type: "uuid", references: "users", onDelete: "SET NULL" },
    // queued, running, done, failed
    status: { type: "varchar(20)", notNull: true, default: "queued" },
    status_before: { type: "varchar(40)" },
    status_after: { type: "varchar(40)" },
    // The opinion the bot gave, as it was then, and the row of the shadow record that holds it
    review_id: {
      type: "uuid",
      references: "contract_reviews",
      onDelete: "SET NULL",
    },
    verdict: { type: "varchar(20)" },
    reasons: { type: "jsonb" },
    // What the model with vision was asked for this contract: the model, the files and the tokens
    vision: { type: "jsonb" },
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });

  pgm.createIndex("bot_reviews", "created_at");
  // One review at a time for each contract: a second click while it waits finds the first one
  pgm.sql(
    "CREATE UNIQUE INDEX bot_reviews_one_active ON bot_reviews (contract_id) WHERE status IN ('queued', 'running');",
  );

  // Whether a person agrees with an opinion of the bot, and in a few words what it got wrong: one
  // answer of each person for each opinion, which they can change
  pgm.createTable("review_feedback", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    review_id: {
      type: "uuid",
      notNull: true,
      references: "contract_reviews",
      onDelete: "CASCADE",
    },
    user_id: {
      type: "uuid",
      notNull: true,
      references: "users",
      onDelete: "CASCADE",
    },
    agrees: { type: "boolean", notNull: true },
    note: { type: "varchar(300)" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    updated_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  pgm.addConstraint("review_feedback", "review_feedback_one_per_person", {
    unique: ["review_id", "user_id"],
  });

  // What the model with vision was asked in an audit run, for the cost of the bot
  pgm.addColumn("audit_runs", { vision: { type: "jsonb" } });

  pgm.sql(`
    UPDATE users
    SET features = ARRAY(
      SELECT DISTINCT unnest(features || ARRAY['${FEATURES.join("', '")}']::varchar[])
      ORDER BY 1
    ),
    updated_at = now()
    WHERE 'update:user:others' = ANY(features);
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
  pgm.dropColumn("audit_runs", "vision");
  pgm.dropTable("review_feedback");
  pgm.dropTable("bot_reviews");
};
