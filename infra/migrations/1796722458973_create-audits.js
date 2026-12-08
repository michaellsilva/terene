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
  // One pass of the audit over the clients' registrations, asked from the app and done by the worker.
  // It reads the registration of the client of each contract, one at a time, and saves each contract as
  // it goes.
  pgm.createTable("audit_runs", {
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
    // The reading that says which contracts there are: the latest one that finished well
    reading_id: { type: "uuid", references: "readings", onDelete: "SET NULL" },
    reading_finished_at: { type: "timestamptz" },
    // Contracts this run audits, and the ones it leaves for the next run, past its limit
    target_count: { type: "integer" },
    waiting_count: { type: "integer" },
    // Registrations read so far, and the ones the external system refused
    audited_count: { type: "integer", notNull: true, default: 0 },
    failed_count: { type: "integer", notNull: true, default: 0 },
    // The counters city by city, [{ code, target_count, waiting_count, audited_count, failed_count }],
    // so an account that sees some cities gets only theirs. Null until the run plans its contracts.
    cities: { type: "jsonb" },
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

  pgm.createIndex("audit_runs", "created_at");
  // One run at a time: a second request gets the one already queued or running
  pgm.sql(
    "CREATE UNIQUE INDEX audit_runs_one_active ON audit_runs ((true)) WHERE status IN ('queued', 'running');",
  );

  // What the audit found in each contract the last time it looked. Nothing personal is kept: no value
  // of the registration, only which field is blank, how many contacts there are and which document is
  // not attached.
  pgm.createTable("contract_audits", {
    contract_id: {
      type: "uuid",
      primaryKey: true,
      references: "contracts",
      onDelete: "CASCADE",
    },
    // clear: nothing found; findings: something to fix; unknown: the audit could not tell. Null while
    // the registration was never read (only an error so far).
    verdict: {
      type: "varchar(20)",
      check: "verdict IN ('clear', 'findings', 'unknown')",
    },
    findings: { type: "jsonb" },
    // Marks about the registration: whether the person was found, how many attachments and contacts
    facts: { type: "jsonb" },
    // The contract's status when it was audited: an approval after it asks for a new look
    contract_status: { type: "varchar(40)" },
    // The version of the rules that gave the verdict: the code's and the profile's
    rules: { type: "varchar(40)" },
    // When the verdict above was given
    audited_at: { type: "timestamptz" },
    // Why the latest look failed, in the app's words; the verdict above is older
    error: { type: "text" },
    checked_at: { type: "timestamptz", notNull: true },
    run_id: { type: "uuid", references: "audit_runs", onDelete: "SET NULL" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_audits");
  pgm.dropTable("audit_runs");
};
