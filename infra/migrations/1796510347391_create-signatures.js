/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

const STATES = [
  "missing_both",
  "missing_broker",
  "missing_buyer",
  "not_sent",
  "company_only",
  "signed",
  "unavailable",
];

// A side of the signature: everyone in it signed, someone is still waiting, someone was not found by the
// signing service, the side has nobody in the request, or a status the profile does not know
const SIDES = ["signed", "waiting", "not_found", "absent", "unknown"];

const list = (values) => values.map((value) => `'${value}'`).join(", ");

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // One sweep over the signatures of the approved contracts, asked from the app and done by the worker.
  // It reads the list of signature requests, then the detail of each request still waiting for the
  // broker or the buyer, and saves each contract as it goes.
  pgm.createTable("signature_sweeps", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    // queued, then running, then done or failed
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: "status IN ('queued', 'running', 'done', 'failed')",
    },
    // The reading that says which contracts are approved: the latest one that finished well
    reading_id: { type: "uuid", references: "readings", onDelete: "SET NULL" },
    reading_finished_at: { type: "timestamptz" },
    // Approved contracts of that reading, and how many of them the list of requests had
    contract_count: { type: "integer" },
    listed_count: { type: "integer" },
    // Requests whose detail the sweep reads, read so far and refused by the external system
    target_count: { type: "integer" },
    checked_count: { type: "integer", notNull: true, default: 0 },
    failed_count: { type: "integer", notNull: true, default: 0 },
    // Signers whose group or status the profile does not know
    unknown_signers: { type: "integer", notNull: true, default: 0 },
    // Name, message and action of the error
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });

  pgm.createIndex("signature_sweeps", "created_at");
  // One sweep at a time: a second request gets the one already queued or running
  pgm.sql(
    "CREATE UNIQUE INDEX signature_sweeps_one_active ON signature_sweeps ((true)) WHERE status IN ('queued', 'running');",
  );

  // Where each approved contract stands with its signatures, as of the last time the worker looked
  pgm.createTable("contract_signatures", {
    contract_id: {
      type: "uuid",
      primaryKey: true,
      references: "contracts",
      onDelete: "CASCADE",
    },
    state: {
      type: "varchar(30)",
      notNull: true,
      check: `state IN (${list(STATES)})`,
    },
    // The latest request that was not cancelled; null when the contract was never sent to sign
    request_code: { type: "bigint" },
    broker: { type: "varchar(20)", check: `broker IN (${list(SIDES)})` },
    buyer: { type: "varchar(20)", check: `buyer IN (${list(SIDES)})` },
    company: { type: "varchar(20)", check: `company IN (${list(SIDES)})` },
    // Why the latest look at the request's detail failed, in the app's words
    error: { type: "text" },
    // When the state above was last confirmed
    checked_at: { type: "timestamptz", notNull: true },
    sweep_id: {
      type: "uuid",
      references: "signature_sweeps",
      onDelete: "SET NULL",
    },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_signatures");
  pgm.dropTable("signature_sweeps");
};
