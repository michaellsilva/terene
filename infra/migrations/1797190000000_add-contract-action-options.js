const ACTIONS = [
  "approve",
  "collect_signature",
  "approve_with_pending",
  "assign",
  "cancel_signature",
];
// What a finished action did. "kept" is from the approvals that waited for the signatures, before the
// menu offered "Aprovar" only to a signed contract.
const RESULTS = [
  "approved",
  "kept",
  "sent",
  "approved_with_pending",
  "assigned",
  "cancelled",
];

const list = (values) => values.map((value) => `'${value}'`).join(", ");

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  pgm.dropConstraint("contract_actions", "contract_actions_action_check");
  pgm.addConstraint(
    "contract_actions",
    "contract_actions_action_check",
    `CHECK (action IN (${list(ACTIONS)}))`,
  );
  pgm.dropConstraint("contract_actions", "contract_actions_result_check");
  pgm.alterColumn("contract_actions", "result", { type: "varchar(40)" });
  pgm.addConstraint(
    "contract_actions",
    "contract_actions_result_check",
    `CHECK (result IN (${list(RESULTS)}))`,
  );
  pgm.addColumns("contract_actions", {
    // "Direcionar atendimento": the attendant chosen, by the source's code, and the name the list gave
    assignee_code: { type: "bigint" },
    assignee_name: { type: "varchar(200)" },
    // "Aprovar com pendência" with "Depois, mandar para assinatura": a second action follows it
    then_collect: { type: "boolean", notNull: true, default: false },
    // The action this one came after
    follows_id: {
      type: "uuid",
      references: "contract_actions",
      onDelete: "SET NULL",
    },
    // "Cancelar assinatura": the request cancelled
    request_code: { type: "bigint" },
  });

  // Who may receive a contract to review, by city, as the source listed them the last time the worker
  // read them (when a menu opened on a contract awaiting review). Only the code, the name and whether
  // the person is online; the list is replaced at each read.
  pgm.createTable("source_attendants", {
    city_code: { type: "varchar(20)", notNull: true },
    code: { type: "bigint", notNull: true },
    name: { type: "varchar(200)", notNull: true },
    online: { type: "boolean", notNull: true, default: false },
    read_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });
  pgm.addConstraint("source_attendants", "source_attendants_pkey", {
    primaryKey: ["city_code", "code"],
  });
};

export const down = (pgm) => {
  pgm.dropTable("source_attendants");
  pgm.dropColumns("contract_actions", [
    "assignee_code",
    "assignee_name",
    "then_collect",
    "follows_id",
    "request_code",
  ]);
  pgm.dropConstraint("contract_actions", "contract_actions_result_check");
  pgm.sql(
    "DELETE FROM contract_actions WHERE action NOT IN ('approve', 'collect_signature') OR result NOT IN ('approved', 'kept', 'sent');",
  );
  pgm.alterColumn("contract_actions", "result", { type: "varchar(20)" });
  pgm.addConstraint(
    "contract_actions",
    "contract_actions_result_check",
    `CHECK (result IN ('approved', 'kept', 'sent'))`,
  );
  pgm.dropConstraint("contract_actions", "contract_actions_action_check");
  pgm.addConstraint(
    "contract_actions",
    "contract_actions_action_check",
    `CHECK (action IN ('approve', 'collect_signature'))`,
  );
};
