// The menu's new actions: a contract in review given back to the queue ("release") and an approved one
// sent to the ERP ("integrate"). Everything here only adds: the code from before it keeps working.
const ACTIONS = [
  "approve",
  "collect_signature",
  "approve_with_pending",
  "assign",
  "cancel_signature",
];
const RESULTS = [
  "approved",
  "kept",
  "sent",
  "approved_with_pending",
  "assigned",
  "cancelled",
];
const NEW_ACTIONS = ["release", "integrate"];
// "already_integrated": the contract was in the ERP from an earlier send, and only the link was made
const NEW_RESULTS = ["released", "integrated", "already_integrated"];

const list = (values) => values.map((value) => `'${value}'`).join(", ");

function check(pgm, column, values) {
  pgm.dropConstraint("contract_actions", `contract_actions_${column}_check`);
  pgm.addConstraint(
    "contract_actions",
    `contract_actions_${column}_check`,
    `CHECK (${column} IN (${list(values)}))`,
  );
}

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  check(pgm, "action", [...ACTIONS, ...NEW_ACTIONS]);
  check(pgm, "result", [...RESULTS, ...NEW_RESULTS]);

  pgm.addColumns("contract_actions", {
    // Who had the contract in review when the person asked, by the name and the source's code: the
    // worker refuses to take it from anyone else
    reviewer_seen: { type: "varchar(200)" },
    reviewer_seen_code: { type: "bigint" },
    // Where the contract stood with the ERP when the person asked
    integration_seen: { type: "varchar(20)" },
  });

  // The sections of the profile's "writes" the worker that read the contract may use, and "menu" when
  // that worker has the menu's own switch on: the menu greys out what it would refuse. Null in a
  // refresh from before this column.
  pgm.addColumns("contract_refreshes", {
    writes: { type: "text[]" },
  });
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropColumns("contract_refreshes", ["writes"]);
  pgm.dropColumns("contract_actions", [
    "reviewer_seen",
    "reviewer_seen_code",
    "integration_seen",
  ]);
  pgm.sql(
    `DELETE FROM contract_actions WHERE action IN (${list(NEW_ACTIONS)}) OR result IN (${list(NEW_RESULTS)});`,
  );
  check(pgm, "result", RESULTS);
  check(pgm, "action", ACTIONS);
};
