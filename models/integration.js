import database from "#infra/database.js";

// Whether each contract was sent to the ERP. The list of signature requests, which the signature sweep
// and the "Atualizar" of a row already read, says it of every contract, so it costs no request of its
// own to the source system. Kept in a table of its own: a reading writes in the contracts at any moment.
const SAVE = `
  INSERT INTO contract_integrations (contract_id, state, checked_at)
  SELECT contracts.id, seen.state, now()
  FROM jsonb_to_recordset($1::jsonb) AS seen (source_code bigint, state text)
  JOIN contracts USING (source_code)
  ON CONFLICT (contract_id) DO UPDATE SET
    state = EXCLUDED.state,
    checked_at = EXCLUDED.checked_at;
`;

// states: a Map of the contract's code to "none", "integrated" or "undone" (infra/source.js). The codes no
// reading saved are left out, and a contract out of the list keeps what was saved before.
async function save(states) {
  if (states.size === 0) {
    return;
  }

  await database.query({
    text: SAVE,
    values: [
      JSON.stringify(
        [...states].map(([code, state]) => ({ source_code: code, state })),
      ),
    ],
  });
}

const integration = {
  save,
};

export default integration;
