import database from "#infra/database.js";

// Rows written straight to the database, for the tests of screens and routes that only read them

// The city of SOURCE_CITIES in .env.test, with the name tests/fake-source.js gives it
const CITY = { code: "10", name: "Cidade Alfa" };

// chat: { total, read, failed, finished, error } of the chats the reading reads after the list.
// cities: the { code, name, launchDate } it read; each one counts the totals with its name. A city with
// chat ({ total, read, failed }) or unknownStatuses keeps them as its own counters, like a reading from
// after the counters went city by city. onlyCities: the cities a reading of the launch round read; a city
// with readAt is one it took in from the reading before, read then.
async function insertDoneReading({
  at = new Date().toISOString(),
  totals = [],
  chat = null,
  cities = [CITY],
  onlyCities = null,
} = {}) {
  const result = await database.query({
    text: `
      INSERT INTO readings (
        status, cities, passes, contract_count, totals, unknown_statuses, created_at, started_at,
        finished_at, chat_total, chat_read, chat_failed, chat_finished_at, chat_error, only_cities
      )
      VALUES (
        'done', $9, 2, $2, $3, '[]', $1, $1, $1, $4, $5, $6,
        CASE WHEN $7::boolean THEN $1::timestamptz + interval '1 minute' END, $8, $10
      )
      RETURNING id;
    `,
    values: [
      at,
      totals.reduce((sum, { count }) => sum + count, 0),
      JSON.stringify(totals),
      chat?.total ?? null,
      chat?.read ?? 0,
      chat?.failed ?? 0,
      chat?.finished ?? false,
      chat?.error ? JSON.stringify(chat.error) : null,
      JSON.stringify(
        cities.map(
          ({
            code,
            name,
            launchDate = null,
            chat: cityChat = null,
            unknownStatuses = null,
            readAt = null,
          }) => ({
            code,
            developments: [],
            launch_date: launchDate,
            name,
            status: "done",
            passes: 2,
            contract_count: totals
              .filter((total) => (total.city ?? CITY.name) === name)
              .reduce((sum, { count }) => sum + count, 0),
            ...(cityChat && {
              chat_total: cityChat.total,
              chat_read: cityChat.read ?? 0,
              chat_failed: cityChat.failed ?? 0,
            }),
            ...(unknownStatuses && { unknown_statuses: unknownStatuses }),
            ...(readAt && { carried: true, read_at: readAt }),
          }),
        ),
      ),
      onlyCities,
    ],
  });

  return result.rows[0].id;
}

// [code, development, identifier, broker, reviewer, status, signature state or null, pendency or null,
// audit or null, approval or null]
// A reviewer is a name, or { code, name } as a reading saves it when the profile gives the code.
// A signature is its state, or { state, checkedAt }, checked at 2026-12-01T15:30Z unless it says when.
// A pendency is { items, automatic, last_message, error, readAt }, read at 2026-12-01T16:00Z unless it
// says when or items is null.
// An audit is { verdict, findings, facts, error, at }, given an hour ago unless it says when or verdict is
// null.
// An approval is { since, integration, checkedAt }: when the contract was approved, its state in the ERP
// ("none", "integrated" or "undone") and when that was seen, 2026-12-01T15:30Z unless it says when.
// The contracts are of city: { code, name }, sent at sentAt. seenAt: when the signatures and the chats
// of all of them were seen, in the place of those two moments. returnedFrom: who had them in review before
// they came back to the queue, { code, name }.
async function insertContracts(
  readingId,
  rows,
  {
    city = CITY,
    sentAt = "2026-12-01T13:00:00Z",
    seenAt = null,
    returnedFrom = null,
  } = {},
) {
  for (const [
    code,
    development,
    identifier,
    broker,
    reviewer,
    status,
    signature,
    pendency,
    audit,
    approval,
  ] of rows) {
    const inserted = await database.query({
      text: `
        INSERT INTO contracts (
          source_code, city_code, city_name, development, identifier, client_name, seller, broker,
          reviewer, sent_at, status, last_reading_id, status_since, reviewer_code, returned_from,
          returned_from_code
        )
        VALUES (
          $1, $9, $10, $2, $3, $4, 'vendedor.teste', $5, $6, $11, $7, $8, $12, $13, $14, $15
        )
        RETURNING id;
      `,
      values: [
        code,
        development,
        identifier,
        `Cliente Secreto ${code}`,
        broker,
        reviewer?.name ?? reviewer,
        status,
        readingId,
        city.code,
        city.name,
        sentAt,
        approval?.since ?? null,
        reviewer?.code ?? null,
        returnedFrom?.name ?? null,
        returnedFrom?.code ?? null,
      ],
    });

    if (approval?.integration) {
      await database.query({
        text: "INSERT INTO contract_integrations (contract_id, state, checked_at) VALUES ($1, $2, $3);",
        values: [
          inserted.rows[0].id,
          approval.integration,
          approval.checkedAt ?? seenAt ?? "2026-12-01T15:30:00Z",
        ],
      });
    }

    if (signature) {
      await database.query({
        text: "INSERT INTO contract_signatures (contract_id, state, checked_at) VALUES ($1, $2, $3);",
        values: [
          inserted.rows[0].id,
          signature.state ?? signature,
          signature.checkedAt ?? seenAt ?? "2026-12-01T15:30:00Z",
        ],
      });
    }

    if (audit) {
      await database.query({
        text: `
          INSERT INTO contract_audits (
            contract_id, verdict, findings, facts, contract_status, rules, audited_at, error, checked_at
          )
          VALUES (
            $1, $2::text, $3, $4, $5, 'seed',
            CASE WHEN $2::text IS NOT NULL THEN COALESCE($7::timestamptz, now() - interval '1 hour') END,
            $6, COALESCE($7::timestamptz, now() - interval '1 hour')
          );
        `,
        values: [
          inserted.rows[0].id,
          audit.verdict ?? null,
          audit.verdict ? JSON.stringify(audit.findings ?? []) : null,
          audit.verdict
            ? JSON.stringify(audit.facts ?? { person: "found" })
            : null,
          status,
          audit.error ?? null,
          audit.at ?? null,
        ],
      });
    }

    if (pendency) {
      await database.query({
        text: `
          INSERT INTO contract_pendencies (
            contract_id, reading_id, items, automatic, last_message, read_at, error, checked_at
          )
          VALUES (
            $1, $2, $3, $4, $5, CASE WHEN $3::jsonb IS NOT NULL THEN $7::timestamptz END, $6, $7
          );
        `,
        values: [
          inserted.rows[0].id,
          readingId,
          pendency.items ? JSON.stringify(pendency.items) : null,
          pendency.automatic ? JSON.stringify(pendency.automatic) : null,
          pendency.last_message ? JSON.stringify(pendency.last_message) : null,
          pendency.error ?? null,
          pendency.readAt ?? seenAt ?? "2026-12-01T16:00:00Z",
        ],
      });
    }
  }
}

// The opinions the review bot gave of one contract, oldest first: [{ verdict, at, status, reasons,
// rules }], kept as the worker keeps them after an audit run. status is the contract's when the opinion
// was given, and rules the version of the rules that gave it.
async function insertReviews(code, opinions) {
  for (const {
    verdict,
    at,
    status = "pending",
    reasons = [],
    rules = "seed",
  } of opinions) {
    await database.query({
      text: `
        INSERT INTO contract_reviews (
          contract_id, verdict, reasons, contract_status, rules, created_at, seen_at
        )
        SELECT id, $2, $5, $3, $6, $4, $4 FROM contracts WHERE source_code = $1;
      `,
      values: [code, verdict, status, at, JSON.stringify(reasons), rules],
    });
  }
}

// What the review bot's queue holds of one contract (models/bot-review.js), oldest first: [{ status,
// at, verdict, reasons, error, vision }]. at is when it was asked for and, unless it is still waiting,
// when it ended. A row with a verdict points at the contract's latest opinion (insertReviews first).
async function insertBotReviews(code, rows) {
  for (const {
    status = "done",
    at = new Date().toISOString(),
    verdict = null,
    reasons = null,
    error = null,
    vision = null,
  } of rows) {
    await database.query({
      text: `
        INSERT INTO bot_reviews (
          contract_id, status, status_before, status_after, review_id, verdict, reasons, error,
          vision, created_at, started_at, finished_at
        )
        SELECT
          contracts.id, $2::text, contracts.status, contracts.status,
          CASE WHEN $3::text IS NOT NULL THEN (
            SELECT id FROM contract_reviews WHERE contract_id = contracts.id
            ORDER BY created_at DESC LIMIT 1
          ) END,
          $3, $4, $5, $6, $7,
          CASE WHEN $2::text <> 'queued' THEN $7::timestamptz END,
          CASE WHEN $2::text IN ('done', 'failed') THEN $7::timestamptz END
        FROM contracts WHERE source_code = $1;
      `,
      values: [
        code,
        status,
        verdict,
        reasons && JSON.stringify(reasons),
        error && JSON.stringify(error),
        vision && JSON.stringify(vision),
        at,
      ],
    });
  }
}

// A contract the review bot is attending, or attended (models/bot-attendance.js): { status, verdict,
// reasons, error } of the attendance and its steps in order, [{ kind, status, text, result, error }].
// Gives the attendance's id.
async function insertBotAttendance(
  code,
  {
    status = "open",
    verdict = null,
    reasons = null,
    error = null,
    integrated = true,
    scheduled = false,
    parked = false,
    steps = [{ kind: "take", status: "queued" }],
  } = {},
) {
  const { rows } = await database.query({
    text: `
      INSERT INTO bot_attendances (
        contract_id, status, verdict, reasons, error, integrated, scheduled, parked, finished_at
      )
      SELECT id, $2::varchar, $3, $4, $5, $6, $7, $8, CASE WHEN $2::varchar <> 'open' THEN now() END
      FROM contracts WHERE source_code = $1
      RETURNING id;
    `,
    values: [
      code,
      status,
      verdict,
      reasons && JSON.stringify(reasons),
      error && JSON.stringify(error),
      integrated,
      scheduled,
      parked,
    ],
  });
  const { id } = rows[0];

  // One at a time, for each to come after the one before
  for (const step of steps) {
    await database.query({
      text: `
        INSERT INTO bot_attendance_steps (
          attendance_id, kind, status, text, result, error, finished_at
        )
        VALUES (
          $1, $2::varchar, $3::varchar, $4, $5, $6,
          CASE WHEN $3::varchar NOT IN ('waiting', 'queued', 'running') THEN now() END
        );
      `,
      values: [
        id,
        step.kind,
        step.status,
        step.text ?? null,
        step.result ? JSON.stringify(step.result) : null,
        step.error ? JSON.stringify(step.error) : null,
      ],
    });
  }

  return id;
}

const seed = {
  CITY,
  insertDoneReading,
  insertContracts,
  insertReviews,
  insertBotReviews,
  insertBotAttendance,
};

export default seed;
