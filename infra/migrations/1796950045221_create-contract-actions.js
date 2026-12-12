/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

const ACTIONS = ["approve", "collect_signature"];
// "waiting": an approval waiting for the broker's and the buyer's signatures
const STATUSES = ["queued", "running", "waiting", "done", "refused", "failed"];
// What a finished action did: approved the contract, left it as it was for lack of signatures, or sent
// it to be signed
const RESULTS = ["approved", "kept", "sent"];

const list = (values) => values.map((value) => `'${value}'`).join(", ");

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // A change made in the source system by a person's click on a contract's row: approve it, or send it to
  // be signed. One write at most, after the contract is read again (models/contract-action.js).
  pgm.createTable("contract_actions", {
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
    action: {
      type: "varchar(40)",
      notNull: true,
      check: `action IN (${list(ACTIONS)})`,
    },
    // Who clicked. A deleted account leaves the action without it.
    requested_by: {
      type: "uuid",
      references: "users",
      onDelete: "SET NULL",
    },
    // The contract's status on the screen when the person clicked: the action is refused if it changed
    status_seen: { type: "varchar(40)", notNull: true },
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: `status IN (${list(STATUSES)})`,
    },
    result: {
      type: "varchar(20)",
      check: `result IN (${list(RESULTS)})`,
    },
    // As read just before and just after the write
    status_before: { type: "varchar(40)" },
    status_after: { type: "varchar(40)" },
    signature_before: { type: "varchar(40)" },
    signature_after: { type: "varchar(40)" },
    // When the write was sent: set before it goes, so the same action never writes twice
    written_at: { type: "timestamptz" },
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });
  pgm.createIndex("contract_actions", "created_at");
  pgm.createIndex("contract_actions", "contract_id");
  // One action at a time on a contract: a second click gets the one already on its way
  pgm.sql(
    "CREATE UNIQUE INDEX contract_actions_one_active ON contract_actions (contract_id) WHERE status IN ('queued', 'running', 'waiting');",
  );
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_actions");
};
