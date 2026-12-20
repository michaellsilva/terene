/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // A contract awaiting review that the review bot took for itself at a person's request
  // (models/bot-attendance.js): it goes through the steps of a review one at a time, and each change in
  // the source system waits for a person's go-ahead
  pgm.createTable("bot_attendances", {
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
    // open, done (approved), released (given back to the queue), stopped (by a person, the contract
    // stays as it is), refused (nothing was written) or failed (the contract was not taken)
    status: { type: "varchar(20)", notNull: true, default: "open" },
    // Whether the contract had been sent to the ERP when the bot last looked (null: not read), and
    // whether the bot is the one to send it
    integrated: { type: "boolean" },
    integrates: { type: "boolean", notNull: true, default: false },
    // The bot's latest opinion of the contract, and the check that gave it
    verdict: { type: "varchar(20)" },
    reasons: { type: "jsonb" },
    bot_review_id: {
      type: "uuid",
      references: "bot_reviews",
      onDelete: "SET NULL",
    },
    // The notices of this contract the source system's notification center brought while the bot waited
    noticed_at: { type: "timestamptz" },
    notices: { type: "integer", notNull: true, default: 0 },
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    finished_at: { type: "timestamptz" },
  });
  pgm.createIndex("bot_attendances", "created_at");
  pgm.createIndex("bot_attendances", "contract_id");
  // One contract at a time
  pgm.sql(
    "CREATE UNIQUE INDEX bot_attendances_one_open ON bot_attendances (status) WHERE status = 'open';",
  );

  // The steps of an attendance, in the order they were set: the next one is added when the one before
  // ends. A step that writes in the source system waits for a person's go-ahead and writes once.
  pgm.createTable("bot_attendance_steps", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    position: { type: "bigserial", notNull: true },
    attendance_id: {
      type: "uuid",
      notNull: true,
      references: "bot_attendances",
      onDelete: "CASCADE",
    },
    // take, announce, integrate, review, collect, notify_sent, wait_signatures, approve,
    // notify_approved, release
    kind: { type: "varchar(30)", notNull: true },
    // waiting (for the go-ahead), queued, running, done, skipped, refused, failed, late (the signatures
    // did not come in time)
    status: { type: "varchar(20)", notNull: true },
    // The message a step sends to the contract's chat, as the person left it
    text: { type: "varchar(1000)" },
    // What the step saw: the contract's status and signature after it, the opinion of a review
    result: { type: "jsonb" },
    error: { type: "jsonb" },
    // Who gave the go-ahead, or skipped it
    decided_by: { type: "uuid", references: "users", onDelete: "SET NULL" },
    decided_at: { type: "timestamptz" },
    // When the wait for the signatures ends
    due_at: { type: "timestamptz" },
    // Set before the write goes: a step that has it never writes again
    written_at: { type: "timestamptz" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });
  pgm.createIndex("bot_attendance_steps", ["attendance_id", "position"]);
  // One step on its way at a time: two decisions at once, or a decision and the worker, add one
  pgm.sql(
    "CREATE UNIQUE INDEX bot_attendance_steps_one_active ON bot_attendance_steps (attendance_id) WHERE status IN ('waiting', 'queued', 'running');",
  );

  // How far the bot has read the source system's notification center: the code of the newest notice it
  // saw and when it last looked. One row.
  pgm.createTable("bot_bell", {
    id: { type: "boolean", primaryKey: true, default: true, check: "id" },
    last_code: { type: "bigint" },
    checked_at: { type: "timestamptz" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropTable("bot_bell");
  pgm.dropTable("bot_attendance_steps");
  pgm.dropTable("bot_attendances");
};
