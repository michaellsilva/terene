const STATUSES = ["queued", "running", "done", "failed"];

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // The contracts awaiting review and in review read again, without the rest of the list
  // (models/review-queue.js)
  pgm.createTable("review_queue_refreshes", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    status: {
      type: "varchar(20)",
      notNull: true,
      default: "queued",
      check: `status IN (${STATUSES.map((status) => `'${status}'`).join(", ")})`,
    },
    // The cities asked for; null is every city the worker reads
    city_codes: { type: "text[]" },
    // How each city stands, with the time its queue was read
    cities: { type: "jsonb" },
    error: { type: "jsonb" },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
    started_at: { type: "timestamptz" },
    finished_at: { type: "timestamptz" },
  });
  pgm.createIndex("review_queue_refreshes", "created_at");

  // A status change seen here belongs to no reading and to no refresh of one contract
  pgm.addColumns("contract_status_changes", {
    queue_refresh_id: {
      type: "uuid",
      references: "review_queue_refreshes",
      onDelete: "CASCADE",
    },
  });
  pgm.dropConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
  );
  pgm.addConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
    "CHECK (reading_id IS NOT NULL OR refresh_id IS NOT NULL OR queue_refresh_id IS NOT NULL)",
  );

  // Null: the source system's list no longer has the contract, so it is in no reading until one sees it
  pgm.alterColumn("contracts", "last_reading_id", { notNull: false });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  // The oldest reading, not the latest: the contract stays out of the lists
  pgm.sql(`
    UPDATE contracts SET last_reading_id = (SELECT id FROM readings ORDER BY created_at LIMIT 1)
    WHERE last_reading_id IS NULL;
  `);
  pgm.alterColumn("contracts", "last_reading_id", { notNull: true });
  pgm.sql(
    "DELETE FROM contract_status_changes WHERE reading_id IS NULL AND refresh_id IS NULL;",
  );
  pgm.dropConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
  );
  pgm.dropColumns("contract_status_changes", ["queue_refresh_id"]);
  pgm.addConstraint(
    "contract_status_changes",
    "contract_status_changes_seen_by",
    "CHECK (reading_id IS NOT NULL OR refresh_id IS NOT NULL)",
  );
  pgm.dropTable("review_queue_refreshes");
};
