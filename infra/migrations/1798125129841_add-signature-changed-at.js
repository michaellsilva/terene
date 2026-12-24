/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const up = (pgm) => {
  // Since when the signatures of a contract stand as they do: the same request, with each side as it is.
  // The nightly sweep reads a request that has been still for days less often (models/stillness.js).
  pgm.addColumns("contract_signatures", {
    changed_at: {
      type: "timestamptz",
      notNull: true,
      default: pgm.func("now()"),
    },
  });

  // The app did not keep when a request was made, but the codes of the requests only grow: one is never
  // older than the newest contract among the requests made before it
  pgm.sql(`
    UPDATE contract_signatures
    SET changed_at = LEAST(dated.asked_at, contract_signatures.checked_at)
    FROM (
      SELECT contract_signatures.contract_id,
        max(contracts.sent_at) OVER (ORDER BY contract_signatures.request_code) AS asked_at
      FROM contract_signatures
      JOIN contracts ON contracts.id = contract_signatures.contract_id
      WHERE contract_signatures.request_code IS NOT NULL
    ) AS dated
    WHERE dated.contract_id = contract_signatures.contract_id;
  `);
};

/**
 * @param pgm {import('node-pg-migrate').MigrationBuilder}
 */
export const down = (pgm) => {
  pgm.dropColumns("contract_signatures", ["changed_at"]);
};
