import database from "#infra/database.js";

// Rows written straight to the database, for the tests of screens and routes that only read them

// chat: { total, read, failed, finished, error } of the chats the reading reads after the list
async function insertDoneReading({
  at = new Date().toISOString(),
  totals = [],
  chat = null,
} = {}) {
  const result = await database.query({
    text: `
      INSERT INTO readings (
        status, city_code, passes, contract_count, totals, unknown_statuses, created_at, started_at,
        finished_at, chat_total, chat_read, chat_failed, chat_finished_at, chat_error
      )
      VALUES (
        'done', '10', 2, $2, $3, '[]', $1, $1, $1, $4, $5, $6,
        CASE WHEN $7::boolean THEN $1::timestamptz + interval '1 minute' END, $8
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
    ],
  });

  return result.rows[0].id;
}

// [code, development, identifier, broker, reviewer, status, signature state or null, pendency or null]
// A pendency is { items, automatic, last_message, error }, read at 2026-12-01T16:00Z unless items is null
async function insertContracts(readingId, rows) {
  for (const [
    code,
    development,
    identifier,
    broker,
    reviewer,
    status,
    signature,
    pendency,
  ] of rows) {
    const inserted = await database.query({
      text: `
        INSERT INTO contracts (
          source_code, city_code, development, identifier, client_name, seller, broker, reviewer,
          sent_at, status, last_reading_id
        )
        VALUES ($1, '10', $2, $3, $4, 'vendedor.teste', $5, $6, '2026-12-01T13:00:00Z', $7, $8)
        RETURNING id;
      `,
      values: [
        code,
        development,
        identifier,
        `Cliente Secreto ${code}`,
        broker,
        reviewer,
        status,
        readingId,
      ],
    });

    if (signature) {
      await database.query({
        text: "INSERT INTO contract_signatures (contract_id, state, checked_at) VALUES ($1, $2, '2026-12-01T15:30:00Z');",
        values: [inserted.rows[0].id, signature],
      });
    }

    if (pendency) {
      await database.query({
        text: `
          INSERT INTO contract_pendencies (
            contract_id, reading_id, items, automatic, last_message, read_at, error, checked_at
          )
          VALUES (
            $1, $2, $3, $4, $5, CASE WHEN $3::jsonb IS NOT NULL THEN '2026-12-01T16:00:00Z'::timestamptz END,
            $6, '2026-12-01T16:00:00Z'
          );
        `,
        values: [
          inserted.rows[0].id,
          readingId,
          pendency.items ? JSON.stringify(pendency.items) : null,
          pendency.automatic ? JSON.stringify(pendency.automatic) : null,
          pendency.last_message ? JSON.stringify(pendency.last_message) : null,
          pendency.error ?? null,
        ],
      });
    }
  }
}

const seed = {
  insertDoneReading,
  insertContracts,
};

export default seed;
