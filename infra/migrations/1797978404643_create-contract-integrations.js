/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // Since when the contract is in its status, as the source system says it; null when it does not
  pgm.addColumn("contracts", { status_since: { type: "timestamptz" } });

  // Whether each contract was sent to the ERP, as the list of signature requests shows it
  // (models/integration.js): none, integrated or undone
  pgm.createTable("contract_integrations", {
    contract_id: {
      type: "uuid",
      primaryKey: true,
      references: "contracts",
      onDelete: "CASCADE",
    },
    state: { type: "varchar(20)", notNull: true },
    checked_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropTable("contract_integrations");
  pgm.dropColumn("contracts", "status_since");
};
