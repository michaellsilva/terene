import database from "#infra/database.js";

// Rows written straight to the database for the tests of the "Ações" page and of its route
// (models/action-log.js): what the worker leaves of an action of a contract's menu, of a distribution
// and of a step of the bot, at the moment the test says. The contracts come from tests/seed.js.

const ON_ITS_WAY = ["queued", "running", "waiting"];

// An action of the contract of that code. at: when it was asked for; by: the id of the account that
// asked, null for one that is gone; written: whether the write went out, as it does in one that ended
// done; assignee: { code, name } of a "Direcionar atendimento"; distributionId: the distribution it is a
// part of. Gives its id.
async function insertAction(
  code,
  {
    action = "approve",
    status = "done",
    at = new Date().toISOString(),
    by = null,
    written = status === "done",
    statusBefore = null,
    statusAfter = null,
    signatureBefore = null,
    signatureAfter = null,
    assignee = null,
    error = null,
    distributionId = null,
  } = {},
) {
  const { rows } = await database.query({
    text: `
      INSERT INTO contract_actions (
        contract_id, action, requested_by, status_seen, status, status_before, status_after,
        signature_before, signature_after, written_at, error, created_at, started_at, finished_at,
        assignee_code, assignee_name, distribution_id
      )
      SELECT
        id, $2::varchar, $3::uuid, COALESCE($5::varchar, status), $4::varchar, $5::varchar,
        $6::varchar, $7::varchar, $8::varchar,
        CASE WHEN $9::boolean THEN $11::timestamptz END, $10::jsonb, $11::timestamptz,
        CASE WHEN $12::boolean THEN $11::timestamptz END,
        CASE WHEN $13::boolean THEN $11::timestamptz END,
        $14::bigint, $15::varchar, $16::uuid
      FROM contracts WHERE source_code = $1
      RETURNING id;
    `,
    values: [
      code,
      action,
      by,
      status,
      statusBefore,
      statusAfter,
      signatureBefore,
      signatureAfter,
      written,
      error && JSON.stringify(error),
      at,
      status !== "queued",
      !ON_ITS_WAY.includes(status),
      assignee?.code ?? null,
      assignee?.name ?? null,
      distributionId,
    ],
  });

  return rows[0].id;
}

// A distribution of the contracts of those cities, asked for by that account. Gives its id.
async function insertDistribution({
  cities = ["10"],
  by = null,
  at = new Date().toISOString(),
} = {}) {
  const { rows } = await database.query({
    text: `
      INSERT INTO contract_distributions (city_codes, requested_by, created_at)
      VALUES ($1::text[], $2::uuid, $3::timestamptz)
      RETURNING id;
    `,
    values: [cities, by, at],
  });

  return rows[0].id;
}

// A step of the bot attending the contract of that code, in an attendance of its own that already
// ended. at: when a person gave the go-ahead; by: the id of that account; written: whether the write
// went out; text: the words of a message to the chat. Gives its id.
async function insertBotStep(
  code,
  {
    kind = "take",
    status = "done",
    at = new Date().toISOString(),
    by = null,
    written = status === "done",
    text = null,
    result = null,
    error = null,
  } = {},
) {
  const { rows } = await database.query({
    text: `
      WITH attendance AS (
        INSERT INTO bot_attendances (contract_id, user_id, status, created_at, finished_at)
        SELECT id, $2::uuid, 'stopped', $3::timestamptz, $3::timestamptz
        FROM contracts WHERE source_code = $1
        RETURNING id
      )
      INSERT INTO bot_attendance_steps (
        attendance_id, kind, status, text, result, error, decided_by, decided_at, written_at,
        created_at, started_at, finished_at
      )
      SELECT
        id, $4::varchar, $5::varchar, $6::varchar, $7::jsonb, $8::jsonb, $2::uuid, $3::timestamptz,
        CASE WHEN $9::boolean THEN $3::timestamptz END,
        $3::timestamptz, $3::timestamptz,
        CASE WHEN $10::boolean THEN $3::timestamptz END
      FROM attendance
      RETURNING id;
    `,
    values: [
      code,
      by,
      at,
      kind,
      status,
      text,
      result && JSON.stringify(result),
      error && JSON.stringify(error),
      written,
      !ON_ITS_WAY.includes(status),
    ],
  });

  return rows[0].id;
}

const actionSeed = {
  insertAction,
  insertDistribution,
  insertBotStep,
};

export default actionSeed;
