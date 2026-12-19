/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // What the source says of each person who may receive a contract besides who they are: how many
  // contracts they may have in review at once (null when the source gives no limit, or the profile does
  // not read it) and the review teams they are in
  pgm.addColumns("source_attendants", {
    review_limit: { type: "integer" },
    teams: { type: "text[]", notNull: true, default: "{}" },
  });

  // The contracts awaiting review of one city handed out among its attendants at a person's request
  // (models/distribution.js): one "Direcionar atendimento" per contract, each an action of its own. How
  // it stands is read from its actions.
  pgm.createTable("contract_distributions", {
    id: {
      type: "uuid",
      primaryKey: true,
      default: pgm.func("gen_random_uuid()"),
    },
    city_code: { type: "varchar(20)", notNull: true },
    // Who asked. A deleted account leaves the distribution without it.
    requested_by: {
      type: "uuid",
      references: "users",
      onDelete: "SET NULL",
    },
    created_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
  pgm.createIndex("contract_distributions", ["city_code", "created_at"]);

  pgm.addColumns("contract_actions", {
    // The distribution this action is a part of
    distribution_id: {
      type: "uuid",
      references: "contract_distributions",
      onDelete: "SET NULL",
    },
  });
  pgm.createIndex("contract_actions", "distribution_id");
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropIndex("contract_actions", "distribution_id");
  pgm.dropColumns("contract_actions", ["distribution_id"]);
  pgm.dropTable("contract_distributions");
  pgm.dropColumns("source_attendants", ["review_limit", "teams"]);
};
