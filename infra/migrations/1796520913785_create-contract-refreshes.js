/**
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

const STATUSES = ["queued", "running", "done", "failed"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const up = (pgm) => {
  // One contract read again on its own, by the button on its row: status, pendência and signature
  pgm.createTable("contract_refreshes", {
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
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: `status IN (${STATUSES.map((status) => `'${status}'`).join(", ")})`,
    },
    // The contract's status before and after, to say when it moved to another list
    status_before: { type: "varchar(40)" },
    status_after: { type: "varchar(40)" },
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });
  pgm.createIndex("contract_refreshes", "created_at");
  // A second click while one is on its way gets the same refresh
  pgm.sql(
    "CREATE UNIQUE INDEX contract_refreshes_one_active ON contract_refreshes (contract_id) WHERE status IN ('queued', 'running');",
  );

  // When the row last came from a refresh instead of a reading
  pgm.addColumns("contracts", {
    refreshed_at: { type: "timestamptz" },
  });

  // A status change seen by a refresh belongs to no reading
  pgm.alterColumn("contract_status_changes", "reading_id", { notNull: false });
  pgm.addColumns("contract_status_changes", {
    refresh_id: {
      type: "uuid",
      references: "contract_refreshes",
      onDelete: "CASCADE",
    },
  });
  pgm.addConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
    "CHECK (reading_id IS NOT NULL OR refresh_id IS NOT NULL)",
  );
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 * @param run {() => void | undefined}
 * @returns {Promise<void> | void}
 */
export const down = (pgm) => {
  pgm.sql("DELETE FROM contract_status_changes WHERE reading_id IS NULL;");
  pgm.dropConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
  );
  pgm.dropColumns("contract_status_changes", ["refresh_id"]);
  pgm.alterColumn("contract_status_changes", "reading_id", { notNull: true });
  pgm.dropColumns("contracts", ["refreshed_at"]);
  pgm.dropTable("contract_refreshes");
};
